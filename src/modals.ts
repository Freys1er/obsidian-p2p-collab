import { App, Modal, Notice, Setting, TAbstractFile, TFile, TFolder } from "obsidian";
import { decodeKeyBundle } from "./crypto";
import type { MemberState } from "./ledger";
import type P2PCollabPlugin from "./main";
import type { ShareSession } from "./share-session";
import type { ExplicitPathRule, KeyBackupFile, PathPerm, ShareType } from "./types";

export class KeyDisplayModal extends Modal {
  constructor(app: App, private titleText: string, private keyText: string) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: this.titleText });
    contentEl.createEl("p", {
      text: "Select and copy the full text below:",
      cls: "p2p-muted",
    });
    const box = contentEl.createEl("textarea", { cls: "p2p-invite-box" });
    box.value = this.keyText;
    box.rows = 8;
    box.readOnly = true;
    box.onclick = () => box.select();
  }
}

export class ImportKeysModal extends Modal {
  private jsonInput = "";

  constructor(
    app: App,
    private onImport: (backup: KeyBackupFile) => Promise<void>
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Import Identity Keys" });
    contentEl.createEl("p", {
      text: "Restore a previously downloaded p2p-collab-keys-*.json backup.",
      cls: "p2p-muted",
    });

    const fileRow = contentEl.createDiv({ cls: "p2p-actions-row" });
    const fileInput = fileRow.createEl("input", { type: "file" });
    fileInput.accept = ".json,application/json";
    fileInput.onchange = async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      this.jsonInput = await f.text();
      box.value = this.jsonInput;
    };

    const box = contentEl.createEl("textarea", { cls: "p2p-invite-box" });
    box.placeholder = "Or paste backup JSON here...";
    box.rows = 7;
    box.oninput = () => (this.jsonInput = box.value);

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText("Restore Keys")
        .setCta()
        .onClick(async () => {
          try {
            const parsed = JSON.parse(this.jsonInput.trim()) as KeyBackupFile;
            if (
              !parsed.identity?.pubKeyId ||
              !parsed.identity?.signingPrivateJwk ||
              !parsed.identity?.ecdhPrivateJwk
            ) {
              throw new Error("Invalid key backup file");
            }
            this.close();
            await this.onImport(parsed);
          } catch {
            new Notice("Invalid key backup JSON.");
          }
        })
    );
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

export class PathPermissionsModal extends Modal {
  constructor(
    app: App,
    private plugin: P2PCollabPlugin,
    private session: ShareSession,
    private relPath: string
  ) {
    super(app);
  }

  onOpen() {
    this.render();
  }

  private render() {
    const { contentEl } = this;
    contentEl.empty();

    const label = this.relPath === "." ? `${this.session.config.name} (Share Root)` : this.relPath;
    contentEl.createEl("h3", { text: `Permissions: ${label}` });
    contentEl.createEl("p", {
      text: `Share: ${this.session.config.name} · Right-click any folder/file to manage access.`,
      cls: "p2p-muted",
    });

    const myPubKeyId = this.plugin.settings.identity?.pubKeyId || "";
    const myPerm = this.session.ledger.getEffectivePathPermission(myPubKeyId, this.relPath);
    const roots = this.session.ledger.getChildren(null);

    if (roots.length === 0) {
      contentEl.createDiv({ text: "Waiting for ledger sync...", cls: "p2p-muted" });
      return;
    }

    const list = contentEl.createDiv({ cls: "p2p-tree" });
    for (const r of roots) {
      this.renderMemberRow(list, r, 0, myPubKeyId, myPerm);
    }
  }

  private renderMemberRow(
    container: HTMLElement,
    member: MemberState,
    depth: number,
    myPubKeyId: string,
    myPerm: PathPerm
  ) {
    const eff = this.session.ledger.getEffectivePathPermission(member.pubKeyId, this.relPath);
    const explicit = member.pathRules.get(this.relPath);
    const canManage = this.session.ledger.canManage(myPubKeyId, member.pubKeyId);
    const localAlias = this.plugin.settings.contacts.find((c) => c.pubKeyId === member.pubKeyId)?.name;

    const row = container.createDiv({ cls: "p2p-tree-row" });
    row.style.marginLeft = `${depth * 14}px`;

    const left = row.createDiv();
    left.createDiv({ text: `${localAlias || member.name || "Peer"}` });
    const statusText = !this.session.ledger.isActiveMember(member.pubKeyId)
      ? "REVOKED"
      : member.pubKeyId === this.session.config.ownerPubKeyId
      ? "OWNER (Write)"
      : `Effective: ${eff.toUpperCase()}${explicit ? ` (set: ${explicit})` : " (inherited)"}`;
    left.createDiv({ text: statusText, cls: "p2p-muted" });

    if (canManage && this.session.ledger.isActiveMember(member.pubKeyId)) {
      const sel = row.createEl("select", { cls: "dropdown" });
      const opts: Array<{ val: ExplicitPathRule; label: string }> = [
        { val: "inherit", label: "Inherit" },
        { val: "none", label: "No Access" },
      ];
      if (myPerm === "read" || myPerm === "write") {
        opts.push({ val: "read", label: "Read" });
      }
      if (myPerm === "write") {
        opts.push({ val: "write", label: "Write" });
      }
      for (const o of opts) {
        const optEl = sel.createEl("option", { value: o.val, text: o.label });
        if ((explicit ?? "inherit") === o.val) optEl.selected = true;
      }
      sel.onchange = async () => {
        try {
          await this.session.setPathPermission(
            member.pubKeyId,
            this.relPath,
            sel.value as ExplicitPathRule
          );
          this.render();
        } catch (err) {
          new Notice(err instanceof Error ? err.message : "Failed to set permission.");
          this.render();
        }
      };
    }

    for (const child of this.session.ledger.getChildren(member.pubKeyId)) {
      this.renderMemberRow(container, child, depth + 1, myPubKeyId, myPerm);
    }
  }
}

export class ManageShareModal extends Modal {
  private selectedContactId = "";
  private pastedKey = "";
  private customNickname = "";
  private saveToContacts = true;
  private collapsed = new Set<string>();
  private selectedMemberId: string | null = null;
  private grantPathInput = ".";
  private grantPermChoice: PathPerm = "read";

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

    const myPubKeyId = this.plugin.settings.identity?.pubKeyId || "";
    const isActive = this.session.ledger.isActiveMember(myPubKeyId);

    if (isActive) {
      contentEl.createEl("h4", { text: "Add Member Under You" });
      contentEl.createEl("p", {
        text: "New members start with No Access until you assign folders/files to them.",
        cls: "p2p-muted",
      });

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
                await this.session.addMemberByKey(bundle, this.customNickname);
                await this.plugin.queueOfferForPeer(this.session, bundle);
                this.selectedMemberId = bundle.pubKeyId;
                new Notice(`Added ${this.customNickname || bundle.name}. Now grant them folder/file access below.`);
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

    contentEl.createEl("h4", { text: "Members (Click a member to view/edit folder access)" });
    const treeEl = contentEl.createDiv({ cls: "p2p-tree" });
    const roots = this.session.ledger.getChildren(null);
    if (roots.length === 0) {
      treeEl.createDiv({ text: "Waiting for ledger sync...", cls: "p2p-muted" });
      return;
    }
    for (const root of roots) {
      this.renderTreeNode(treeEl, root, 0, myPubKeyId);
    }

    if (this.selectedMemberId) {
      this.renderMemberAccessPanel(contentEl, this.selectedMemberId, myPubKeyId);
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
    const isActive = this.session.ledger.isActiveMember(member.pubKeyId);
    const canManage = this.session.ledger.canManage(myPubKeyId, member.pubKeyId);

    const row = container.createDiv({ cls: "p2p-tree-row" });
    if (this.selectedMemberId === member.pubKeyId) {
      row.addClass("is-selected");
    }
    row.style.marginLeft = `${depth * 16}px`;

    const left = row.createDiv({ cls: "p2p-tree-left" });
    if (hasChildren) {
      const toggle = left.createEl("button", {
        text: isCollapsed ? ">" : "v",
        cls: "p2p-tree-toggle",
      });
      toggle.onclick = (e) => {
        e.stopPropagation();
        if (isCollapsed) this.collapsed.delete(member.pubKeyId);
        else this.collapsed.add(member.pubKeyId);
        this.render();
      };
    } else {
      left.createSpan({ text: "-", cls: "p2p-tree-leaf" });
    }

    const localAlias = this.plugin.settings.contacts.find((c) => c.pubKeyId === member.pubKeyId)?.name;
    const info = left.createDiv({ cls: "p2p-tree-clickable" });
    info.createDiv({
      text: `${localAlias || member.name || "Peer"} (${member.pubKeyId.slice(0, 8)})`,
      cls: isActive ? "" : "p2p-muted",
    });
    info.createDiv({
      text: this.session.ledger.getMemberSummaryLabel(member.pubKeyId),
      cls: "p2p-muted",
    });
    info.onclick = () => {
      this.selectedMemberId =
        this.selectedMemberId === member.pubKeyId ? null : member.pubKeyId;
      this.render();
    };

    const controls = row.createDiv({ cls: "p2p-actions-row" });
    const accessBtn = controls.createEl("button", { text: "Access", cls: "p2p-btn-subtle" });
    accessBtn.onclick = () => {
      this.selectedMemberId =
        this.selectedMemberId === member.pubKeyId ? null : member.pubKeyId;
      this.render();
    };

    if (canManage && isActive) {
      const revokeBtn = controls.createEl("button", { text: "Revoke", cls: "p2p-btn-danger" });
      revokeBtn.onclick = async () => {
        await this.session.revokeMember(member.pubKeyId);
        await this.plugin.cancelOffersForPeer(this.session.config.shareId, member.pubKeyId);
        if (this.selectedMemberId === member.pubKeyId) this.selectedMemberId = null;
        this.render();
      };
    }

    if (hasChildren && !isCollapsed) {
      for (const child of children) {
        this.renderTreeNode(container, child, depth + 1, myPubKeyId);
      }
    }
  }

  private renderMemberAccessPanel(container: HTMLElement, targetId: string, myPubKeyId: string) {
    const member = this.session.ledger.getMember(targetId);
    if (!member) return;

    const panel = container.createDiv({ cls: "p2p-access-panel" });
    const localAlias = this.plugin.settings.contacts.find((c) => c.pubKeyId === targetId)?.name;
    panel.createEl("h4", { text: `Access List: ${localAlias || member.name}` });

    const rules = this.session.ledger.getExplicitRules(targetId);
    if (rules.length === 0) {
      panel.createDiv({ text: "No folders or files granted yet.", cls: "p2p-muted" });
    } else {
      for (const r of rules) {
        const line = panel.createDiv({ cls: "p2p-member-row" });
        const pathLabel = r.scopePath === "." ? ". (Entire Share)" : r.scopePath;
        const eff = this.session.ledger.getEffectivePathPermission(targetId, r.scopePath);
        const txt = line.createDiv();
        txt.createDiv({ text: pathLabel });
        txt.createDiv({ text: `Rule: ${r.perm.toUpperCase()} (Effective: ${eff.toUpperCase()})`, cls: "p2p-muted" });

        if (this.session.ledger.canManage(myPubKeyId, targetId)) {
          const actions = line.createDiv({ cls: "p2p-actions-row" });
          const myPathPerm = this.session.ledger.getEffectivePathPermission(myPubKeyId, r.scopePath);
          if (myPathPerm === "write") {
            const flip = actions.createEl("button", {
              text: r.perm === "write" ? "Set Read" : "Set Write",
              cls: "p2p-btn-subtle",
            });
            flip.onclick = async () => {
              await this.session.setPathPermission(
                targetId,
                r.scopePath,
                r.perm === "write" ? "read" : "write"
              );
              this.render();
            };
          }
          const rem = actions.createEl("button", { text: "Remove", cls: "p2p-btn-danger" });
          rem.onclick = async () => {
            await this.session.setPathPermission(targetId, r.scopePath, "inherit");
            this.render();
          };
        }
      }
    }

    if (this.session.ledger.canManage(myPubKeyId, targetId) && this.session.ledger.isActiveMember(targetId)) {
      const paths = this.session.getAllShareRelPaths();
      new Setting(panel)
        .setName("Grant Folder or File")
        .addDropdown((d) => {
          for (const p of paths) {
            if (this.session.ledger.getEffectivePathPermission(myPubKeyId, p) !== "none") {
              d.addOption(p, p === "." ? ". (Entire Share)" : p);
            }
          }
          d.setValue(this.grantPathInput).onChange((v) => (this.grantPathInput = v));
        })
        .addDropdown((d) => {
          const myPerm = this.session.ledger.getEffectivePathPermission(myPubKeyId, this.grantPathInput);
          d.addOption("read", "Read");
          if (myPerm === "write" || myPerm === "none") d.addOption("write", "Write");
          d.addOption("none", "No Access");
          d.setValue(this.grantPermChoice).onChange((v) => (this.grantPermChoice = v as PathPerm));
        })
        .addButton((b) =>
          b
            .setButtonText("Grant")
            .setCta()
            .onClick(async () => {
              try {
                await this.session.setPathPermission(
                  targetId,
                  this.grantPathInput,
                  this.grantPermChoice
                );
                this.render();
              } catch (err) {
                new Notice(err instanceof Error ? err.message : "Cannot grant that permission.");
              }
            })
        );
    }
  }
}
