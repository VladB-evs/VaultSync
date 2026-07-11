import { App, PluginSettingTab, Setting } from "obsidian";
import type VaultSyncPlugin from "./main";

export class VaultSyncSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: VaultSyncPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl).setName("Supabase connection").setHeading();

		new Setting(containerEl)
			.setName("Supabase URL")
			.setDesc("Project URL from Project Settings → Data API, e.g. https://xxxx.supabase.co")
			.addText((text) =>
				text
					.setPlaceholder("https://xxxx.supabase.co")
					.setValue(this.plugin.settings.supabaseUrl)
					.onChange(async (value) => {
						this.plugin.settings.supabaseUrl = value.trim();
						await this.plugin.saveSettings();
						this.plugin.resetConnection();
					})
			);

		new Setting(containerEl)
			.setName("Anon / publishable key")
			.setDesc("From Project Settings → API Keys. Never use the service_role key.")
			.addText((text) =>
				text
					.setPlaceholder("eyJ... or sb_publishable_...")
					.setValue(this.plugin.settings.supabaseAnonKey)
					.onChange(async (value) => {
						this.plugin.settings.supabaseAnonKey = value.trim();
						await this.plugin.saveSettings();
						this.plugin.resetConnection();
					})
			);

		new Setting(containerEl)
			.setName("Email")
			.setDesc("The user account you created in Supabase Authentication.")
			.addText((text) =>
				text
					.setPlaceholder("you@example.com")
					.setValue(this.plugin.settings.email)
					.onChange(async (value) => {
						this.plugin.settings.email = value.trim();
						await this.plugin.saveSettings();
						this.plugin.resetConnection();
					})
			);

		new Setting(containerEl)
			.setName("Password")
			.addText((text) => {
				text.inputEl.type = "password";
				text
					.setValue(this.plugin.settings.password)
					.onChange(async (value) => {
						this.plugin.settings.password = value;
						await this.plugin.saveSettings();
						this.plugin.resetConnection();
					});
			});

		new Setting(containerEl)
			.setName("Test connection")
			.setDesc("Sign in and verify the files table is reachable.")
			.addButton((btn) =>
				btn.setButtonText("Test").onClick(async () => {
					btn.setDisabled(true);
					await this.plugin.testConnection();
					btn.setDisabled(false);
				})
			);

		new Setting(containerEl).setName("Sync behavior").setHeading();

		new Setting(containerEl)
			.setName("Sync automatically")
			.setDesc("Sync on startup and on a repeating interval.")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.autoSync).onChange(async (value) => {
					this.plugin.settings.autoSync = value;
					await this.plugin.saveSettings();
					this.plugin.restartIntervalSync();
				})
			);

		new Setting(containerEl)
			.setName("Sync interval (minutes)")
			.addSlider((slider) =>
				slider
					.setLimits(1, 60, 1)
					.setValue(this.plugin.settings.syncIntervalMinutes)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.syncIntervalMinutes = value;
						await this.plugin.saveSettings();
						this.plugin.restartIntervalSync();
					})
			);

		new Setting(containerEl)
			.setName("Sync on file changes")
			.setDesc("Trigger a sync shortly after you create, edit, rename or delete a file.")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.syncOnFileChange).onChange(async (value) => {
					this.plugin.settings.syncOnFileChange = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("Live sync")
			.setDesc(
				"Listen for changes from your other device via Supabase Realtime and apply them within seconds."
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.liveSync).onChange(async (value) => {
					this.plugin.settings.liveSync = value;
					await this.plugin.saveSettings();
					this.plugin.resetConnection();
				})
			);
	}
}
