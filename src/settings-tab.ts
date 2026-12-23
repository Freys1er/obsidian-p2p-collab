import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type P2PCollabPlugin from "./main";
import { ImportKeysModal, KeyDisplayModal } from "./modals";

export class P2PSettingsTab extends PluginSettingTab {
  private mountInputs = new Map<string, string>();

  constructor(app: App, private plugin: P2PCollabPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "P2P Collab" });

    new Setting(containerEl)
      .setName("P2P Shares Sidebar")
      .setDesc("Manage shares, contacts, and folder permissions inside the sidebar.")
      .addButton((b) =>
        b
          .setButtonText("Open P2P Shares")
          .setCta()
          .onClick(() => this.plugin.openSidebarFromSettings({ page: "home" }))
      )
      .addButton((b) =>
        b.setButtonText("+ New Share").onClick(() => {
          this.plugin.openSidebarFromSettings({ page: "create" });
        })
      );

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
          try {
            await navigator.clipboard.writeText(key);
            new Notice("Copied p2p-key:... to clipboard!");
          } catch {
            new KeyDisplayModal(this.app, "Your Public Key", key).open();
          }
        })
      );

    new Setting(containerEl)
      .setName("Backup / Restore Identity Keys (Public + Private)")
      .setDesc("Download a JSON backup of your keys so you can keep your Owner/Manager access across devices.")
      .addButton((b) =>
        b.setButtonText("Download Keys").onClick(() => {
          this.plugin.downloadIdentityBackup();
        })
      )
      .addButton((b) =>
        b.setButtonText("View Backup JSON").onClick(() => {
          const json = this.plugin.getIdentityBackupJson();
          if (json) new KeyDisplayModal(this.app, "Identity Key Backup (Keep Private!)", json).open();
        })
      )
      .addButton((b) =>
        b.setButtonText("Import Keys").onClick(() => {
          new ImportKeysModal(this.app, async (backup) => {
            await this.plugin.importIdentityBackup(backup);
            this.display();
          }).open();
        })
      );

    new Setting(containerEl)
      .setName("Saved Contacts")
      .setDesc(`${this.plugin.settings.contacts.length} saved contact(s)`)
      .addButton((b) =>
        b.setButtonText("Manage Contacts").onClick(() => {
          this.plugin.openSidebarFromSettings({ page: "contacts" });
        })
      );

    const incoming = this.plugin.settings.incomingShares;
    if (incoming.length > 0) {
      containerEl.createEl("h3", { text: "Incoming Shares" });
      for (const item of incoming) {
        const defaultPath =
          this.mountInputs.get(item.payload.shareId) ??
          (item.payload.type === "folder"
            ? `Shared/${item.payload.name}`
            : `Shared/${item.payload.name}.md`);

        new Setting(containerEl)
          .setName(`${item.payload.name} (from ${item.fromName})`)
          .setDesc(`Type: ${item.payload.type}. Choose vault path to mount into:`)
          .addText((t) =>
            t.setValue(defaultPath).onChange((v) => {
              this.mountInputs.set(item.payload.shareId, v.trim());
            })
          )
          .addButton((b) =>
            b
              .setButtonText("Accept")
              .setCta()
              .onClick(async () => {
                const mount = this.mountInputs.get(item.payload.shareId) || defaultPath;
                this.mountInputs.delete(item.payload.shareId);
                await this.plugin.acceptIncomingShare(item.payload.shareId, mount);
                this.display();
              })
          )
          .addButton((b) =>
            b.setButtonText("Decline").onClick(async () => {
              await this.plugin.declineIncomingShare(item.payload.shareId);
              this.display();
            })
          );
      }
    }

    const sessions = this.plugin.getSessions();
    if (sessions.length > 0) {
      containerEl.createEl("h3", { text: "Active Shares" });
      for (const s of sessions) {
        new Setting(containerEl)
          .setName(`${s.config.name}`)
          .setDesc(`Path: ${s.config.localPath} · ${s.getPeerCount()} peer(s) live`)
          .addButton((b) =>
            b.setButtonText("Manage in Sidebar").onClick(() => {
              this.plugin.openSidebarFromSettings({
                page: "manage",
                shareId: s.config.shareId,
                tab: "members",
              });
            })
          )
          .addButton((b) =>
            b.setButtonText(s.isOwner() ? "Delete" : "Leave").onClick(async () => {
              await this.plugin.removeShare(s.config.shareId);
              this.display();
            })
          );
      }
    }

    containerEl.createEl("h3", { text: "Signaling Network" });

    new Setting(containerEl)
      .setName("Signaling Mode")
      .setDesc("Peers connect on any shared network. Auto uses both Cloudflare and free public Nostr relays as backup.")
      .addDropdown((d) =>
        d
          .addOption("auto", "Auto (Cloudflare + Nostr Fallback)")
          .addOption("cloudflare", "Cloudflare / Custom Server Only")
          .addOption("nostr", "Nostr Public Relays Only")
          .setValue(this.plugin.settings.signalingMode || "auto")
          .onChange(async (v) => {
            this.plugin.settings.signalingMode = v as "auto" | "cloudflare" | "nostr";
            await this.plugin.saveSettings();
            await this.plugin.applySignalingSettings();
          })
      );

    new Setting(containerEl)
      .setName("Signaling Server URL")
      .setDesc("Cloudflare Durable Object or custom /room/<id> WebSocket relay.")
      .addText((t) =>
        t.setValue(this.plugin.settings.signalingUrl).onChange(async (v) => {
          this.plugin.settings.signalingUrl = v.trim();
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Nostr Relays (comma-separated)")
      .setDesc("Used in Auto and Nostr Only modes for zero-account fallback discovery.")
      .addText((t) =>
        t.setValue(this.plugin.settings.nostrRelays || "").onChange(async (v) => {
          this.plugin.settings.nostrRelays = v.trim();
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl).addButton((b) =>
      b
        .setButtonText("Apply & Reconnect All Shares")
        .setCta()
        .onClick(async () => {
          await this.plugin.applySignalingSettings();
        })
    );
  }
}
