import { App, Modal, Notice, Setting, TAbstractFile, TFile, TFolder } from "obsidian";
import { decodeKeyBundle } from "./crypto";
import type { MemberState } from "./ledger";
import type P2PCollabPlugin from "./main";
import type { ShareSession } from "./share-session";
import type { ShareType } from "./types";

export class KeyDisplayModal extends Modal {
  constructor(app: App, private keyText: string) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Your Public Key" });
    contentEl.createEl("p", {
      text: "Select and copy the full p2p-key string below:",
      cls: "p2p-muted",
    });
    const box = contentEl.createEl("textarea", { cls: "p2p-invite-box" });
    box.value = this.keyText;
    box.rows = 6;
    box.readOnly = true;
    box.onclick = () => box.select();
  }
}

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
      .setDesc("Ask them to click 'Copy Key' in their P2P Shares panel.")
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
  private grantWrite = true;
  private grantShare = false;
  private saveToContacts = true;
  private collapsed = new Set<string>();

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
      text: `Path: ${this.session.config.localPath || "(Unmounted)"} · Peers live: ${this.session.getPeerCount()} · Your role: ${this.session.getMyRoleLabel()}`,
      cls: "p2p-muted",
    });

    const myPerms = this.session.getMyPermissions();
    const myPubKeyId = this.plugin.settings.identity?.pubKeyId || "";

    if (myPerms.canShare) {
      contentEl.createEl("h4", { text: "Add Member Under You" });

      const contacts = this.plugin.settings.contacts;
      if (contacts.length > 0) {
        new Setting(contentEl).setName("Pick Saved Contact").addDropdown((d) => {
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

      if (!myPerms.canWrite) this.grantWrite = false;
      new Setting(contentEl)
        .setName("Can Write (Push Edits)")
        .setDesc("Off = Read-Only (local edits stay private).")
        .addToggle((t) => {
          t.setValue(this.grantWrite && myPerms.canWrite);
          t.setDisabled(!myPerms.canWrite);
          t.onChange((v) => (this.grantWrite = v));
        });

      new Setting(contentEl)
        .setName("Manager (Can Share & Manage Sub-Peers)")
        .setDesc("Allows them to add and manage peers under themselves.")
        .addToggle((t) => {
          t.setValue(this.grantShare);
          t.onChange((v) => (this.grantShare = v));
        });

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
                await this.session.addMemberByKey(
                  bundle,
                  this.grantWrite && myPerms.canWrite,
                  this.grantShare,
                  this.customNickname
                );
                await this.plugin.queueOfferForPeer(this.session, bundle);
                new Notice(`Added ${this.customNickname || bundle.name} and sent share.`);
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

    contentEl.createEl("h4", { text: "Permission Hierarchy" });
    const treeEl = contentEl.createDiv({ cls: "p2p-tree" });
    const roots = this.session.ledger.getChildren(null);
    if (roots.length === 0) {
      treeEl.createDiv({ text: "Waiting for ledger sync...", cls: "p2p-muted" });
      return;
    }
    for (const root of roots) {
      this.renderTreeNode(treeEl, root, 0, myPubKeyId);
    }
  }

  private renderTreeNode(
    container: HTMLElement,
    member: MemberState,
    depth: number,
    myPubKeyId: string
  ) {
    const children = this.session.ledger.getChildren(member.pubKeyId);
    const hasChildren = children.length > 0;
    const isCollapsed = this.collapsed.has(member.pubKeyId);
    const perms = this.session.ledger.getEffectivePermissions(member.pubKeyId);
    const myPerms = this.session.getMyPermissions();
    const canManage = this.session.ledger.canManage(myPubKeyId, member.pubKeyId);

    const row = container.createDiv({ cls: "p2p-tree-row" });
    row.style.marginLeft = `${depth * 16}px`;

    const left = row.createDiv({ cls: "p2p-tree-left" });
    if (hasChildren) {
      const toggle = left.createEl("button", {
        text: isCollapsed ? ">" : "v",
        cls: "p2p-tree-toggle",
      });
      toggle.onclick = () => {
        if (isCollapsed) this.collapsed.delete(member.pubKeyId);
        else this.collapsed.add(member.pubKeyId);
        this.render();
      };
    } else {
      left.createSpan({ text: "-", cls: "p2p-tree-leaf" });
    }

    const localAlias = this.plugin.settings.contacts.find((c) => c.pubKeyId === member.pubKeyId)?.name;
    const info = left.createDiv();
    info.createDiv({
      text: `${localAlias || member.name || "Peer"} (${member.pubKeyId.slice(0, 8)})`,
      cls: perms.canRead ? "" : "p2p-muted",
    });
    info.createDiv({
      text: this.session.ledger.formatRoleLabel(member.pubKeyId),
      cls: "p2p-muted",
    });

    if (canManage && perms.canRead) {
      const controls = row.createDiv({ cls: "p2p-actions-row" });

      if (myPerms.canWrite) {
        const writeBtn = controls.createEl("button", {
          text: member.canWrite ? "Write: On" : "Write: Off",
          cls: "p2p-btn-subtle",
        });
        writeBtn.onclick = async () => {
          await this.session.changeMemberPermissions(
            member.pubKeyId,
            !member.canWrite,
            member.canShare
          );
          this.render();
        };
      }

      const mgrBtn = controls.createEl("button", {
        text: member.canShare ? "Mgr: On" : "Mgr: Off",
        cls: "p2p-btn-subtle",
      });
      mgrBtn.onclick = async () => {
        await this.session.changeMemberPermissions(
          member.pubKeyId,
          member.canWrite,
          !member.canShare
        );
        this.render();
      };

      const revokeBtn = controls.createEl("button", {
        text: "Revoke",
        cls: "p2p-btn-danger",
      });
      revokeBtn.onclick = async () => {
        await this.session.revokeMember(member.pubKeyId);
        await this.plugin.cancelOffersForPeer(this.session.config.shareId, member.pubKeyId);
        this.render();
      };
    }

    if (hasChildren && !isCollapsed) {
      for (const child of children) {
        this.renderTreeNode(container, child, depth + 1, myPubKeyId);
      }
    }
  }
}
