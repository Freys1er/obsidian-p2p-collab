import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type P2PCollabPlugin from "./main";
import { ContactsModal } from "./modals";

export class P2PSettingsTab extends PluginSettingTab {
  constructor(app: App, private plugin: P2PCollabPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "P2P Collab Settings" });

    new Setting(containerEl)
      .setName("Nickname (Display Name)")
      .setDesc("Shown on your live text cursor, floating mouse pointer, and share ledgers.")
      .addText((t) =>
        t.setValue(this.plugin.settings.displayName).onChange(async (v) => {
          await this.plugin.updateDisplayName(v.trim());
        })
      );

    new Setting(containerEl)
      .setName("My Public Key")
      .setDesc(`Key ID: ${this.plugin.settings.identity?.pubKeyId ?? "..."}`)
      .addButton((b) =>
        b.setButtonText("Copy My Key").onClick(async () => {
          const key = this.plugin.getMyPublicKeyString();
          if (!key) return;
          await navigator.clipboard?.writeText(key).catch(() => {});
          new Notice("Copied p2p-key:... to clipboard!");
        })
      );

    new Setting(containerEl)
      .setName("Saved Contacts")
      .setDesc(`${this.plugin.settings.contacts.length} saved contact(s)`)
      .addButton((b) =>
        b.setButtonText("Manage Contacts").onClick(() => {
          new ContactsModal(this.app, this.plugin).open();
        })
      );

    new Setting(containerEl)
      .setName("Signaling Server URL")
      .setDesc("WebSocket URL of your Cloudflare Durable Object signaling relay.")
      .addText((t) =>
        t.setValue(this.plugin.settings.signalingUrl).onChange(async (v) => {
          this.plugin.settings.signalingUrl = v.trim();
          await this.plugin.saveSettings();
        })
      );
  }
}
