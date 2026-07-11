import { Notice, Plugin, moment } from "obsidian";
import { RemoteStore } from "./remote";
import { SyncEngine, SyncHost, SyncResult } from "./sync";
import { VaultSyncSettingTab } from "./settings";
import { DEFAULT_SETTINGS, PluginData, SyncIndex, VaultSyncSettings } from "./types";

const FILE_EVENT_DEBOUNCE_MS = 8_000;
const REALTIME_DEBOUNCE_MS = 2_000;

export default class VaultSyncPlugin extends Plugin implements SyncHost {
	settings: VaultSyncSettings = { ...DEFAULT_SETTINGS };
	index: SyncIndex = {};
	lastSyncAt: number | null = null;

	remote!: RemoteStore;
	private engine = new SyncEngine(this);
	private connected = false;
	private applying = 0;
	private statusEl!: HTMLElement;
	private fileEventTimer: number | null = null;
	private realtimeTimer: number | null = null;
	private intervalId: number | null = null;

	async onload(): Promise<void> {
		await this.loadPluginData();

		this.statusEl = this.addStatusBarItem();
		this.updateStatus("idle");

		this.addRibbonIcon("refresh-cw", "VaultSync: sync now", () => void this.syncNow(true));
		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			callback: () => void this.syncNow(true),
		});

		this.addSettingTab(new VaultSyncSettingTab(this.app, this));

		this.registerVaultEvents();
		this.restartIntervalSync();

		if (this.settings.autoSync && this.isConfigured()) {
			// Wait for the vault to finish indexing before the startup sync.
			this.app.workspace.onLayoutReady(() => void this.syncNow(false));
		}
	}

	async onunload(): Promise<void> {
		if (this.connected) await this.remote.destroy();
	}

	// ---- SyncHost ----

	async saveIndex(): Promise<void> {
		await this.savePluginData();
	}

	beginApply(): void {
		this.applying++;
	}

	endApply(): void {
		this.applying--;
	}

	// ---- Connection ----

	isConfigured(): boolean {
		const s = this.settings;
		return !!(s.supabaseUrl && s.supabaseAnonKey && s.email && s.password);
	}

	resetConnection(): void {
		if (this.connected) void this.remote.destroy();
		this.connected = false;
	}

	private async ensureConnected(): Promise<void> {
		if (this.connected) return;
		if (!this.isConfigured()) {
			throw new Error("VaultSync is not configured yet (see plugin settings)");
		}
		this.remote = new RemoteStore(this.settings);
		await this.remote.signIn(this.settings.email, this.settings.password);
		this.connected = true;
		if (this.settings.liveSync) this.subscribeRealtime();
	}

	async testConnection(): Promise<void> {
		try {
			this.resetConnection();
			await this.ensureConnected();
			await this.remote.fetchAllMeta();
			new Notice("VaultSync: connection OK");
		} catch (e) {
			new Notice(`VaultSync: ${e instanceof Error ? e.message : String(e)}`, 8000);
		}
	}

	private subscribeRealtime(): void {
		this.remote.client
			.channel("vaultsync-files")
			.on(
				"postgres_changes",
				{
					event: "*",
					schema: "public",
					table: "files",
					filter: `user_id=eq.${this.remote.userId}`,
				},
				() => this.scheduleRealtimeSync()
			)
			.subscribe();
	}

	private scheduleRealtimeSync(): void {
		// Our own pushes also emit realtime events; the diff makes the extra sync a no-op.
		if (this.realtimeTimer !== null) window.clearTimeout(this.realtimeTimer);
		this.realtimeTimer = window.setTimeout(() => {
			this.realtimeTimer = null;
			void this.syncNow(false);
		}, REALTIME_DEBOUNCE_MS);
	}

	// ---- Triggers ----

	private registerVaultEvents(): void {
		const onFileEvent = () => {
			if (!this.settings.syncOnFileChange || this.applying > 0 || !this.isConfigured()) return;
			if (this.fileEventTimer !== null) window.clearTimeout(this.fileEventTimer);
			this.fileEventTimer = window.setTimeout(() => {
				this.fileEventTimer = null;
				void this.syncNow(false);
			}, FILE_EVENT_DEBOUNCE_MS);
		};
		this.app.workspace.onLayoutReady(() => {
			this.registerEvent(this.app.vault.on("create", onFileEvent));
			this.registerEvent(this.app.vault.on("modify", onFileEvent));
			this.registerEvent(this.app.vault.on("delete", onFileEvent));
			this.registerEvent(this.app.vault.on("rename", onFileEvent));
		});
	}

	restartIntervalSync(): void {
		if (this.intervalId !== null) {
			window.clearInterval(this.intervalId);
			this.intervalId = null;
		}
		if (!this.settings.autoSync) return;
		this.intervalId = window.setInterval(
			() => void this.syncNow(false),
			this.settings.syncIntervalMinutes * 60_000
		);
		this.registerInterval(this.intervalId);
	}

	// ---- Sync ----

	async syncNow(interactive: boolean): Promise<void> {
		if (!this.isConfigured()) {
			if (interactive) new Notice("VaultSync: configure Supabase in the plugin settings first");
			return;
		}
		this.updateStatus("syncing");
		try {
			await this.ensureConnected();
			const result = await this.engine.sync();
			this.lastSyncAt = Date.now();
			await this.savePluginData();
			this.updateStatus("idle");
			if (result) this.report(result, interactive);
		} catch (e) {
			this.updateStatus("error");
			const msg = e instanceof Error ? e.message : String(e);
			console.error("VaultSync:", e);
			if (interactive) new Notice(`VaultSync: ${msg}`, 8000);
		}
	}

	private report(result: SyncResult, interactive: boolean): void {
		const changes =
			result.pushed + result.pulled + result.deletedLocal + result.deletedRemote;
		if (result.errors.length > 0) {
			console.error("VaultSync errors:", result.errors);
			new Notice(
				`VaultSync: ${result.errors.length} file(s) failed to sync (see console)`,
				8000
			);
		}
		if (result.conflicts > 0) {
			new Notice(
				`VaultSync: ${result.conflicts} conflict(s) resolved, older versions kept as "(conflict ...)" copies`,
				8000
			);
		}
		if (interactive) {
			new Notice(
				changes === 0
					? "VaultSync: already up to date"
					: `VaultSync: ${result.pushed} up, ${result.pulled} down, ${
							result.deletedLocal + result.deletedRemote
					  } deleted`
			);
		}
	}

	private updateStatus(state: "idle" | "syncing" | "error"): void {
		if (state === "syncing") {
			this.statusEl.setText("VaultSync: syncing...");
		} else if (state === "error") {
			this.statusEl.setText("VaultSync: error");
		} else {
			this.statusEl.setText(
				this.lastSyncAt
					? `VaultSync: synced ${moment(this.lastSyncAt).format("HH:mm")}`
					: "VaultSync: idle"
			);
		}
	}

	// ---- Persistence ----

	private async loadPluginData(): Promise<void> {
		const data = (await this.loadData()) as Partial<PluginData> | null;
		this.settings = { ...DEFAULT_SETTINGS, ...data?.settings };
		this.index = data?.index ?? {};
		this.lastSyncAt = data?.lastSyncAt ?? null;
	}

	async saveSettings(): Promise<void> {
		await this.savePluginData();
	}

	private async savePluginData(): Promise<void> {
		const data: PluginData = {
			settings: this.settings,
			index: this.index,
			lastSyncAt: this.lastSyncAt,
		};
		await this.saveData(data);
	}
}
