import { App, Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import type P2PCollabPlugin from "./main";
import { ContactsModal, ManageShareModal } from "./modals";

export class P2PSettingsTab extends PluginSettingTab {
  constructor(app: App, private plugin: P2PCollabPlugin) {
    super(app, plugin);
  }

  private showCopyFallback(title: string, value: string) {
    const modal = new Modal(this.app);
    modal.onOpen = () => {
      const { contentEl } = modal;
      contentEl.empty();
      contentEl.createEl("h3", { text: title });
      contentEl.createEl("p", { text: "Clipboard access failed. Select and copy the text below manually:" });
      const ta = contentEl.createEl("textarea");
      ta.value = value;
      ta.readOnly = true;
      ta.style.width = "100%";
      ta.style.minHeight = "140px";
      ta.style.marginTop = "8px";
      ta.focus();
      ta.select();
    };
    modal.open();
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "P2P Collab Settings" });

    new Setting(containerEl)
      .setName("Open P2P Shares Panel")
      .setDesc("Open the shares panel (on mobile it opens in the left side menu, next to Files).")
      .addButton((b) =>
        b
          .setButtonText("Open Shares Panel")
          .setCta()
          .onClick(() => this.plugin.openSidebarFromSettings())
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
            this.showCopyFallback("Your Public Key", key);
          }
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

    this.renderIncomingShares(containerEl);
    this.renderActiveShares(containerEl);
  }

  private renderIncomingShares(containerEl: HTMLElement) {
    containerEl.createEl("h3", { text: "Incoming Shares" });
    const incoming = this.plugin.settings.incomingShares;
    if (incoming.length === 0) {
      containerEl.createEl("p", { text: "No incoming shares right now." });
      return;
    }

    for (const item of incoming) {
      const defaultPath = `Shared/${item.payload.name}`;
      let mountPath = defaultPath;

      const setting = new Setting(containerEl)
        .setName(item.payload.name)
        .setDesc(`From ${item.fromName} · ${item.payload.type === "folder" ? "Folder" : "File"}`)
        .addText((t) =>
          t.setPlaceholder(defaultPath).setValue(defaultPath).onChange((v) => {
            mountPath = v.trim() || defaultPath;
          })
        );

      setting.addButton((b) =>
        b
          .setButtonText("Accept")
          .setCta()
          .onClick(async () => {
            await this.plugin.acceptIncomingShare(item.payload.shareId, mountPath);
            this.display();
          })
      );
      setting.addButton((b) =>
        b.setButtonText("Decline").onClick(async () => {
          await this.plugin.declineIncomingShare(item.payload.shareId);
          this.display();
        })
      );
    }
  }

  private renderActiveShares(containerEl: HTMLElement) {
    containerEl.createEl("h3", { text: "Active Shares" });
    const sessions = this.plugin.getSessions();
    if (sessions.length === 0) {
      containerEl.createEl("p", { text: "No active shares." });
      return;
    }

    const myPubKey = this.plugin.settings.identity?.pubKeyId;
    for (const session of sessions) {
      const owned = session.config.ownerPubKeyId === myPubKey;
      const peerCount = session.getPeerCount();
      const setting = new Setting(containerEl)
        .setName(session.config.name)
        .setDesc(
          `${owned ? "Owned" : "Joined"} · ${session.config.type} · ${session.config.localPath} · ${peerCount} peer${peerCount === 1 ? "" : "s"}`
        );

      setting.addButton((b) =>
        b.setButtonText(owned ? "Manage" : "Members").onClick(() => {
          new ManageShareModal(this.app, this.plugin, session).open();
        })
      );

      setting.addButton((b) =>
        b
          .setButtonText(owned ? "Delete" : "Leave")
          .setWarning()
          .onClick(async () => {
            const ok = confirm(`${owned ? "Delete" : "Leave"} share "${session.config.name}"?`);
            if (!ok) return;
            await this.plugin.removeShare(session.config.shareId);
            this.display();
          })
      );
    }
  }
}
