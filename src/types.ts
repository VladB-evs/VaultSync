export interface VaultSyncSettings {
	supabaseUrl: string;
	supabaseAnonKey: string;
	email: string;
	password: string;
	autoSync: boolean;
	syncIntervalMinutes: number;
	liveSync: boolean;
	syncOnFileChange: boolean;
}

export const DEFAULT_SETTINGS: VaultSyncSettings = {
	supabaseUrl: "",
	supabaseAnonKey: "",
	email: "",
	password: "",
	autoSync: true,
	syncIntervalMinutes: 5,
	liveSync: true,
	syncOnFileChange: true,
};

/** State of a file at the time of the last successful sync. */
export interface IndexEntry {
	hash: string;
	mtime: number;
}

/** Local index: path -> state at last sync. Persisted in the plugin data file. */
export type SyncIndex = Record<string, IndexEntry>;

/** Row shape of the public.files table (content omitted for diffing). */
export interface RemoteFileMeta {
	path: string;
	content_hash: string;
	mtime: number;
	size: number;
	is_binary: boolean;
	deleted: boolean;
	updated_at: string;
}

export interface RemoteFileRow extends RemoteFileMeta {
	content: string | null;
}

export interface PluginData {
	settings: VaultSyncSettings;
	index: SyncIndex;
	lastSyncAt: number | null;
}
