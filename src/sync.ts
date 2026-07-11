import { App, TFile, normalizePath } from "obsidian";
import { RemoteStore } from "./remote";
import { sha256Hex } from "./hash";
import { IndexEntry, RemoteFileMeta, SyncIndex } from "./types";

/** Extensions synced as text rows in Postgres; everything else goes to the storage bucket. */
const TEXT_EXTENSIONS = new Set([
	"md", "txt", "canvas", "json", "csv", "css",
	"yml", "yaml", "tex", "org", "html", "htm",
]);

export interface SyncResult {
	pushed: number;
	pulled: number;
	deletedLocal: number;
	deletedRemote: number;
	conflicts: number;
	errors: string[];
}

interface LocalFileState {
	file: TFile;
	hash: string;
	mtime: number;
	size: number;
}

export interface SyncHost {
	app: App;
	remote: RemoteStore;
	index: SyncIndex;
	saveIndex(): Promise<void>;
	/** Suppress vault-event-triggered syncs while the engine writes remote changes locally. */
	beginApply(): void;
	endApply(): void;
}

export function isTextPath(path: string): boolean {
	const ext = path.split(".").pop()?.toLowerCase() ?? "";
	return TEXT_EXTENSIONS.has(ext);
}

export class SyncEngine {
	private running = false;
	private queued = false;

	constructor(private host: SyncHost) {}

	/** Run a full sync. Concurrent calls are coalesced into one follow-up run. */
	async sync(): Promise<SyncResult | null> {
		if (this.running) {
			this.queued = true;
			return null;
		}
		this.running = true;
		try {
			let result = await this.runOnce();
			while (this.queued) {
				this.queued = false;
				result = await this.runOnce();
			}
			return result;
		} finally {
			this.running = false;
		}
	}

	private async runOnce(): Promise<SyncResult> {
		const result: SyncResult = {
			pushed: 0, pulled: 0, deletedLocal: 0, deletedRemote: 0, conflicts: 0, errors: [],
		};
		const { app, remote, index } = this.host;

		const local = await this.scanVault();
		const remoteMeta = await remote.fetchAllMeta();

		const allPaths = new Set<string>([
			...local.keys(),
			...remoteMeta.keys(),
			...Object.keys(index),
		]);

		const pushPaths: string[] = [];
		const pushTombstones: string[] = [];
		const pullPaths: string[] = [];
		const deleteLocalPaths: string[] = [];
		/** Paths where the losing side must be preserved as a conflict copy before pull/push. */
		const conflictSaveRemote: string[] = [];
		const conflictSaveLocal: string[] = [];
		const newIndex: SyncIndex = {};

		for (const path of allPaths) {
			const idx: IndexEntry | undefined = index[path];
			const loc = local.get(path);
			const rem = remoteMeta.get(path);
			const remoteLiveHash = rem && !rem.deleted ? rem.content_hash : null;

			const localChanged = idx ? (loc ? loc.hash !== idx.hash : true) : !!loc;
			const remoteChanged = idx ? remoteLiveHash !== idx.hash : remoteLiveHash !== null;

			if (!localChanged && !remoteChanged) {
				if (loc && idx) newIndex[path] = idx;
				continue;
			}

			if (localChanged && !remoteChanged) {
				if (loc) {
					pushPaths.push(path);
				} else if (rem && !rem.deleted) {
					pushTombstones.push(path);
				}
				// Locally deleted and no live remote row: just drop the index entry.
				continue;
			}

			if (!localChanged && remoteChanged) {
				if (remoteLiveHash !== null) {
					pullPaths.push(path);
				} else if (loc) {
					deleteLocalPaths.push(path);
				}
				continue;
			}

			// Both sides changed since last sync.
			if (loc && remoteLiveHash !== null && loc.hash === remoteLiveHash) {
				newIndex[path] = { hash: loc.hash, mtime: loc.mtime };
				continue;
			}
			if (!loc && remoteLiveHash === null) continue; // deleted on both sides

			if (!loc) {
				// Deleted here but edited remotely: keep the remote edit (never lose content).
				pullPaths.push(path);
				continue;
			}
			if (remoteLiveHash === null) {
				// Deleted remotely but edited here: keep the local edit.
				pushPaths.push(path);
				continue;
			}

			// True content conflict: last write wins, loser saved as a conflict copy.
			result.conflicts++;
			if (loc.mtime >= rem!.mtime) {
				conflictSaveRemote.push(path);
				pushPaths.push(path);
			} else {
				conflictSaveLocal.push(path);
				pullPaths.push(path);
			}
		}

		this.host.beginApply();
		try {
			// 1. Preserve conflict losers before they get overwritten.
			for (const path of conflictSaveLocal) {
				try {
					await this.saveLocalConflictCopy(path, local.get(path)!);
				} catch (e) {
					result.errors.push(`Conflict copy for ${path}: ${errMsg(e)}`);
				}
			}
			for (const path of conflictSaveRemote) {
				try {
					await this.saveRemoteConflictCopy(path, remoteMeta.get(path)!);
				} catch (e) {
					result.errors.push(`Conflict copy for ${path}: ${errMsg(e)}`);
				}
			}

			// 2. Pull remote changes into the vault.
			const pullTextPaths = pullPaths.filter((p) => !remoteMeta.get(p)!.is_binary);
			const pullBinaryPaths = pullPaths.filter((p) => remoteMeta.get(p)!.is_binary);
			const textRows = await remote.fetchContent(pullTextPaths);
			for (const path of pullTextPaths) {
				try {
					const row = textRows.get(path);
					if (!row || row.content === null) throw new Error("row has no content");
					await this.writeLocal(path, row.content, row.mtime);
					newIndex[path] = { hash: row.content_hash, mtime: row.mtime };
					result.pulled++;
				} catch (e) {
					result.errors.push(`Pull ${path}: ${errMsg(e)}`);
				}
			}
			for (const path of pullBinaryPaths) {
				try {
					const meta = remoteMeta.get(path)!;
					const bytes = await remote.downloadBinary(path);
					await this.writeLocal(path, bytes, meta.mtime);
					newIndex[path] = { hash: meta.content_hash, mtime: meta.mtime };
					result.pulled++;
				} catch (e) {
					result.errors.push(`Pull ${path}: ${errMsg(e)}`);
				}
			}

			// 3. Delete files removed remotely.
			for (const path of deleteLocalPaths) {
				try {
					const file = app.vault.getAbstractFileByPath(normalizePath(path));
					if (file) await app.vault.trash(file, false);
					result.deletedLocal++;
				} catch (e) {
					result.errors.push(`Delete ${path}: ${errMsg(e)}`);
				}
			}

			// 4. Push local changes.
			const textRowsToUpsert: Parameters<RemoteStore["upsertRows"]>[0] = [];
			for (const path of pushPaths) {
				const loc = local.get(path)!;
				try {
					if (isTextPath(path)) {
						const content = await app.vault.read(loc.file);
						textRowsToUpsert.push({
							path,
							content,
							content_hash: loc.hash,
							mtime: loc.mtime,
							size: loc.size,
							is_binary: false,
							deleted: false,
						});
					} else {
						const bytes = await app.vault.readBinary(loc.file);
						await remote.uploadBinary(path, bytes);
						textRowsToUpsert.push({
							path,
							content: null,
							content_hash: loc.hash,
							mtime: loc.mtime,
							size: loc.size,
							is_binary: true,
							deleted: false,
						});
					}
					newIndex[path] = { hash: loc.hash, mtime: loc.mtime };
					result.pushed++;
				} catch (e) {
					result.errors.push(`Push ${path}: ${errMsg(e)}`);
					delete newIndex[path];
				}
			}

			// 5. Push tombstones for local deletions.
			for (const path of pushTombstones) {
				const rem = remoteMeta.get(path)!;
				textRowsToUpsert.push({
					path,
					content: null,
					content_hash: rem.content_hash,
					mtime: Date.now(),
					size: 0,
					is_binary: rem.is_binary,
					deleted: true,
				});
				if (rem.is_binary) await remote.deleteBinary(path);
				result.deletedRemote++;
			}

			if (textRowsToUpsert.length > 0) {
				await remote.upsertRows(textRowsToUpsert);
			}
		} finally {
			this.host.endApply();
		}

		this.host.index = newIndex;
		await this.host.saveIndex();
		return result;
	}

	/** Build the current local state, reusing known hashes when mtime and size are unchanged. */
	private async scanVault(): Promise<Map<string, LocalFileState>> {
		const { app, index } = this.host;
		const result = new Map<string, LocalFileState>();
		for (const file of app.vault.getFiles()) {
			const idx = index[file.path];
			let hash: string;
			if (idx && idx.mtime === file.stat.mtime) {
				hash = idx.hash;
			} else if (isTextPath(file.path)) {
				hash = await sha256Hex(await app.vault.read(file));
			} else {
				hash = await sha256Hex(await app.vault.readBinary(file));
			}
			result.set(file.path, {
				file,
				hash,
				mtime: file.stat.mtime,
				size: file.stat.size,
			});
		}
		return result;
	}

	private async ensureParentFolders(path: string): Promise<void> {
		const parts = path.split("/");
		parts.pop();
		let dir = "";
		for (const part of parts) {
			dir = dir ? `${dir}/${part}` : part;
			if (!(await this.host.app.vault.adapter.exists(dir))) {
				await this.host.app.vault.adapter.mkdir(dir);
			}
		}
	}

	private async writeLocal(
		path: string,
		data: string | ArrayBuffer,
		mtime: number
	): Promise<void> {
		const { app } = this.host;
		const normalized = normalizePath(path);
		await this.ensureParentFolders(normalized);
		if (typeof data === "string") {
			await app.vault.adapter.write(normalized, data, { mtime });
		} else {
			await app.vault.adapter.writeBinary(normalized, data, { mtime });
		}
	}

	private conflictPath(path: string): string {
		const dot = path.lastIndexOf(".");
		const base = dot > 0 ? path.slice(0, dot) : path;
		const ext = dot > 0 ? path.slice(dot) : "";
		const stamp = new Date()
			.toISOString()
			.slice(0, 16)
			.replace("T", " ")
			.replace(":", "-");
		return `${base} (conflict ${stamp})${ext}`;
	}

	/** The local version lost a conflict: copy it aside before the remote version overwrites it. */
	private async saveLocalConflictCopy(path: string, loc: LocalFileState): Promise<void> {
		const target = this.conflictPath(path);
		if (isTextPath(path)) {
			await this.writeLocal(target, await this.host.app.vault.read(loc.file), loc.mtime);
		} else {
			await this.writeLocal(target, await this.host.app.vault.readBinary(loc.file), loc.mtime);
		}
	}

	/** The remote version lost a conflict: materialize it locally as a conflict copy. */
	private async saveRemoteConflictCopy(path: string, meta: RemoteFileMeta): Promise<void> {
		const target = this.conflictPath(path);
		if (meta.is_binary) {
			const bytes = await this.host.remote.downloadBinary(path);
			await this.writeLocal(target, bytes, meta.mtime);
		} else {
			const rows = await this.host.remote.fetchContent([path]);
			const row = rows.get(path);
			if (!row || row.content === null) throw new Error("remote row has no content");
			await this.writeLocal(target, row.content, meta.mtime);
		}
	}
}

function errMsg(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
