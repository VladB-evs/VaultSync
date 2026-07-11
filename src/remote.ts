import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { VaultSyncSettings, RemoteFileMeta, RemoteFileRow } from "./types";
import { sha256Hex } from "./hash";

const BUCKET = "attachments";
const PAGE_SIZE = 1000;
const CONTENT_CHUNK = 20;
const UPSERT_CHUNK = 50;

/**
 * Thin wrapper around the Supabase client: auth, files table access, and
 * attachment storage. Binary files are stored in the bucket under
 * `<user_id>/<sha256(path)>` so keys stay valid regardless of path characters.
 */
export class RemoteStore {
	client: SupabaseClient;
	userId: string | null = null;

	constructor(settings: VaultSyncSettings) {
		this.client = createClient(settings.supabaseUrl, settings.supabaseAnonKey, {
			auth: {
				persistSession: true,
				autoRefreshToken: true,
				detectSessionInUrl: false,
				storageKey: "vaultsync-auth",
			},
		});
	}

	async signIn(email: string, password: string): Promise<void> {
		const { data: sessionData } = await this.client.auth.getSession();
		if (sessionData.session) {
			this.userId = sessionData.session.user.id;
			return;
		}
		const { data, error } = await this.client.auth.signInWithPassword({ email, password });
		if (error) throw new Error(`Login failed: ${error.message}`);
		this.userId = data.user.id;
	}

	async destroy(): Promise<void> {
		await this.client.removeAllChannels();
	}

	/** Fetch metadata for all rows (paginated), without file content. */
	async fetchAllMeta(): Promise<Map<string, RemoteFileMeta>> {
		const result = new Map<string, RemoteFileMeta>();
		for (let from = 0; ; from += PAGE_SIZE) {
			const { data, error } = await this.client
				.from("files")
				.select("path, content_hash, mtime, size, is_binary, deleted, updated_at")
				.range(from, from + PAGE_SIZE - 1);
			if (error) throw new Error(`Fetching remote file list failed: ${error.message}`);
			for (const row of data as RemoteFileMeta[]) result.set(row.path, row);
			if (!data || data.length < PAGE_SIZE) break;
		}
		return result;
	}

	/** Fetch full rows (including text content) for the given paths, in chunks. */
	async fetchContent(paths: string[]): Promise<Map<string, RemoteFileRow>> {
		const result = new Map<string, RemoteFileRow>();
		for (let i = 0; i < paths.length; i += CONTENT_CHUNK) {
			const chunk = paths.slice(i, i + CONTENT_CHUNK);
			const { data, error } = await this.client
				.from("files")
				.select("path, content, content_hash, mtime, size, is_binary, deleted, updated_at")
				.in("path", chunk);
			if (error) throw new Error(`Fetching remote content failed: ${error.message}`);
			for (const row of data as RemoteFileRow[]) result.set(row.path, row);
		}
		return result;
	}

	/** Upsert text rows (content inline) and tombstones. */
	async upsertRows(
		rows: Array<{
			path: string;
			content: string | null;
			content_hash: string;
			mtime: number;
			size: number;
			is_binary: boolean;
			deleted: boolean;
		}>
	): Promise<void> {
		if (!this.userId) throw new Error("Not signed in");
		for (let i = 0; i < rows.length; i += UPSERT_CHUNK) {
			const chunk = rows.slice(i, i + UPSERT_CHUNK).map((r) => ({
				...r,
				user_id: this.userId,
				updated_at: new Date().toISOString(),
			}));
			const { error } = await this.client
				.from("files")
				.upsert(chunk, { onConflict: "user_id,path" });
			if (error) throw new Error(`Uploading changes failed: ${error.message}`);
		}
	}

	private async storageKey(path: string): Promise<string> {
		if (!this.userId) throw new Error("Not signed in");
		return `${this.userId}/${await sha256Hex(path)}`;
	}

	async uploadBinary(path: string, bytes: ArrayBuffer): Promise<void> {
		const key = await this.storageKey(path);
		const { error } = await this.client.storage
			.from(BUCKET)
			.upload(key, bytes, { upsert: true, contentType: "application/octet-stream" });
		if (error) throw new Error(`Uploading attachment "${path}" failed: ${error.message}`);
	}

	async downloadBinary(path: string): Promise<ArrayBuffer> {
		const key = await this.storageKey(path);
		const { data, error } = await this.client.storage.from(BUCKET).download(key);
		if (error || !data) {
			throw new Error(`Downloading attachment "${path}" failed: ${error?.message ?? "no data"}`);
		}
		return await data.arrayBuffer();
	}

	async deleteBinary(path: string): Promise<void> {
		const key = await this.storageKey(path);
		// Best effort: the tombstone row is the source of truth, a stale object only wastes space.
		await this.client.storage.from(BUCKET).remove([key]);
	}
}
