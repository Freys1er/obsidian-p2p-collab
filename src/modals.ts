import { App, Modal, Notice, Setting, TAbstractFile, TFile, TFolder } from "obsidian";
import { decodeKeyBundle } from "./crypto";
import type P2PCollabPlugin from "./main";
import type { ShareSession } from "./share-session";
import type { Role, ShareType } from "./types";

export class CreateShareModal extends Modal {
  private path = "";
  private name = "";
  private type: ShareType = "folder";

  constructor(
    app: App,
    initialFile: TAbstractFile | null,
    private onCreate: (name: string, type: ShareType, localPath: string) => Promise<void>
  ) {
    super(app);
    if (initialFile instanceof TFile) {
      this.type = "note";
      this.path = initialFile.path;
      this.name = initialFile.basename;
    } else if (initialFile instanceof TFolder) {
      this.type = "folder";
      this.path = initialFile.path;
      this.name = initialFile.name || "Shared Vault";
    }
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Create P2P Share" });

    new Setting(contentEl)
      .setName("Share Type")
      .addDropdown((d) =>
        d
          .addOption("folder", "Folder (whole tree)")
          .addOption("note", "Single File")
          .setValue(this.type)
          .onChange((v) => (this.type = v as ShareType))
      );

    new Setting(contentEl)
      .setName("Vault Path")
      .setDesc("Folder path (e.g. Work/ProjectA) or file path (e.g. Notes/Pitch.md)")
      .addText((t) => t.setValue(this.path).onChange((v) => (this.path = v.trim())));

    new Setting(contentEl)
      .setName("Share Name")
      .addText((t) => t.setValue(this.name).onChange((v) => (this.name = v.trim())));

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText("Create Share")
        .setCta()
        .onClick(async () => {
          if (!this.path) {
            new Notice("Enter a folder or file path.");
            return;
          }
          const abs = this.app.vault.getAbstractFileByPath(this.path);
          if (!abs) {
            new Notice(`Path not found in vault: ${this.path}`);
            return;
          }
          this.close();
          await this.onCreate(this.name || this.path, this.type, this.path);
        })
    );
  }
}

export class ContactsModal extends Modal {
  private keyInput = "";
  private nicknameInput = "";
  private editingPubKeyId: string | null = null;
  private editNameValue = "";

  constructor(app: App, private plugin: P2PCollabPlugin) {
    super(app);
  }

  onOpen() {
    this.render();
  }

  private render() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: "Contacts (Public Keys)" });

    new Setting(contentEl)
      .setName("Paste Friend's Public Key")
      .setDesc("Ask them to click 'Copy Key' in their P2P Shares sidebar.")
      .addTextArea((t) =>
        t
          .setPlaceholder("p2p-key:...")
          .setValue(this.keyInput)
          .onChange((v) => (this.keyInput = v.trim()))
      );

    new Setting(contentEl)
      .setName("Nickname (optional)")
      .setDesc("Overrides the nickname inside their key.")
      .addText((t) =>
        t
          .setPlaceholder("Sam")
          .setValue(this.nicknameInput)
          .onChange((v) => (this.nicknameInput = v.trim()))
      );

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText("Save Contact")
        .setCta()
        .onClick(async () => {
          try {
            const bundle = decodeKeyBundle(this.keyInput);
            const savedName = this.nicknameInput || bundle.name;
            await this.plugin.saveContact(bundle, this.nicknameInput);
            this.keyInput = "";
            this.nicknameInput = "";
            new Notice(`Saved contact: ${savedName}`);
            this.render();
          } catch {
            new Notice("Invalid p2p-key:... string.");
          }
        })
    );

    contentEl.createEl("h4", { text: "Saved Contacts" });
    if (this.plugin.settings.contacts.length === 0) {
      contentEl.createDiv({ text: "No contacts saved yet.", cls: "p2p-muted" });
    }
    for (const c of this.plugin.settings.contacts) {
      const row = contentEl.createDiv({ cls: "p2p-member-row" });
      const info = row.createDiv();

      if (this.editingPubKeyId === c.pubKeyId) {
        const input = info.createEl("input", {
          type: "text",
          value: this.editNameValue,
          cls: "p2p-mount-input",
        });
        input.oninput = () => (this.editNameValue = input.value);
        input.onkeydown = async (e) => {
          if (e.key === "Enter") {
            await this.plugin.renameContact(c.pubKeyId, this.editNameValue);
            this.editingPubKeyId = null;
            this.render();
          }
        };

        const controls = row.createDiv({ cls: "p2p-actions-row" });
        const saveBtn = controls.createEl("button", { text: "Save", cls: "mod-cta" });
        saveBtn.onclick = async () => {
          await this.plugin.renameContact(c.pubKeyId, this.editNameValue);
          this.editingPubKeyId = null;
          this.render();
        };
        const cancelBtn = controls.createEl("button", { text: "Cancel" });
        cancelBtn.onclick = () => {
          this.editingPubKeyId = null;
          this.render();
        };
      } else {
        info.createDiv({ text: c.name });
        info.createDiv({ text: `Key: ${c.pubKeyId.slice(0, 12)}...`, cls: "p2p-muted" });

        const controls = row.createDiv({ cls: "p2p-actions-row" });
        const editBtn = controls.createEl("button", { text: "Rename" });
        editBtn.onclick = () => {
          this.editingPubKeyId = c.pubKeyId;
          this.editNameValue = c.name;
          this.render();
        };
        const del = controls.createEl("button", { text: "Remove" });
        del.onclick = async () => {
          await this.plugin.removeContact(c.pubKeyId);
          this.render();
        };
      }
    }
  }
}

export class ManageShareModal extends Modal {
  private selectedContactId = "";
  private pastedKey = "";
  private customNickname = "";
  private selectedRole: Role = "editor";
  private saveToContacts = true;

  constructor(app: App, private plugin: P2PCollabPlugin, private session: ShareSession) {
    super(app);
  }

  onOpen() {
    this.render();
  }

  private render() {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h3", { text: `Manage "${this.session.config.name}"` });
    contentEl.createEl("p", {
      text: `Path: ${this.session.config.localPath || "(Unmounted)"} · Peers live: ${this.session.getPeerCount()}`,
      cls: "p2p-muted",
    });

    const isOwner = this.session.getMyRole() === "owner";

    if (isOwner) {
      contentEl.createEl("h4", { text: "Add Member by Public Key" });

      const contacts = this.plugin.settings.contacts;
      if (contacts.length > 0) {
        new Setting(contentEl)
          .setName("Pick Saved Contact")
          .addDropdown((d) => {
            d.addOption("", "-- Or paste key below --");
            for (const c of contacts) {
              d.addOption(c.pubKeyId, `${c.name} (${c.pubKeyId.slice(0, 8)})`);
            }
            d.setValue(this.selectedContactId).onChange((v) => {
              this.selectedContactId = v;
            });
          });
      }

      new Setting(contentEl)
        .setName("Paste Public Key")
        .setDesc("Once added, this share automatically appears in their Incoming list.")
        .addTextArea((t) =>
          t
            .setPlaceholder("p2p-key:...")
            .setValue(this.pastedKey)
            .onChange((v) => (this.pastedKey = v.trim()))
        );

      new Setting(contentEl)
        .setName("Nickname Override (optional)")
        .addText((t) =>
          t
            .setPlaceholder("Use name from key")
            .setValue(this.customNickname)
            .onChange((v) => (this.customNickname = v.trim()))
        );

      new Setting(contentEl)
        .setName("Permission Role")
        .addDropdown((d) =>
          d
            .addOption("editor", "Editor (Read & Push)")
            .addOption("reader", "Reader (Local edits won't push)")
            .setValue(this.selectedRole)
            .onChange((v) => (this.selectedRole = v as Role))
        );

      new Setting(contentEl)
        .setName("Save new key to Contacts")
        .addToggle((t) => t.setValue(this.saveToContacts).onChange((v) => (this.saveToContacts = v)))
        .addButton((b) =>
          b
            .setButtonText("Add Member")
            .setCta()
            .onClick(async () => {
              try {
                let bundle;
                if (this.selectedContactId) {
                  const c = this.plugin.settings.contacts.find(
                    (x) => x.pubKeyId === this.selectedContactId
                  );
                  if (!c) throw new Error("Contact not found");
                  bundle = {
                    v: 1 as const,
                    pubKeyId: c.pubKeyId,
                    name: c.name,
                    signingPublicJwk: c.signingPublicJwk,
                    ecdhPublicJwk: c.ecdhPublicJwk,
                  };
                } else {
                  bundle = decodeKeyBundle(this.pastedKey);
                  if (this.saveToContacts) {
                    await this.plugin.saveContact(bundle, this.customNickname);
                  }
                }
                await this.session.addMemberByKey(bundle, this.selectedRole, this.customNickname);
                await this.plugin.queueOfferForPeer(this.session, bundle);
                new Notice(`Added ${this.customNickname || bundle.name} (${this.selectedRole}) and sent share.`);
                this.selectedContactId = "";
                this.pastedKey = "";
                this.customNickname = "";
                this.render();
              } catch (err) {
                new Notice(err instanceof Error ? err.message : "Invalid public key.");
              }
            })
        );
    }

    contentEl.createEl("h4", { text: "Members (Signed Ledger)" });
    for (const m of this.session.ledger.getMembers()) {
      const row = contentEl.createDiv({ cls: "p2p-member-row" });
      const info = row.createDiv();
      const localAlias = this.plugin.settings.contacts.find((c) => c.pubKeyId === m.pubKeyId)?.name;
      info.createDiv({ text: `${localAlias || m.name || "Peer"} (${m.pubKeyId.slice(0, 10)}...)` });
      info.createDiv({
        text: m.revoked ? "REVOKED" : `Role: ${m.role.toUpperCase()}`,
        cls: "p2p-muted",
      });

      if (isOwner && !m.revoked && m.role !== "owner") {
        const controls = row.createDiv({ cls: "p2p-actions-row" });
        const toggleBtn = controls.createEl("button", {
          text: m.role === "editor" ? "Make Reader" : "Make Editor",
        });
        toggleBtn.onclick = async () => {
          await this.session.changeMemberRole(m.pubKeyId, m.role === "editor" ? "reader" : "editor");
          this.render();
        };

        const revokeBtn = controls.createEl("button", { text: "Revoke" });
        revokeBtn.onclick = async () => {
          await this.session.revokeMember(m.pubKeyId);
          await this.plugin.cancelOffersForPeer(this.session.config.shareId, m.pubKeyId);
          this.render();
        };
      }
    }
  }
}
