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
  private searchQuery = "";
  private showRevoked = false;

  constructor(
    app: App,
    private plugin: P2PCollabPlugin,
    private session: ShareSession,
    private relPath: string
  ) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass("p2p-modal-wide");
    this.render();
  }

  private render() {
    const { contentEl } = this;
    contentEl.empty();

    const header = contentEl.createDiv({ cls: "p2p-modal-header" });
    const titleWrap = header.createDiv();
    const isRoot = this.relPath === ".";
    const breadcrumb = isRoot
      ? `${this.session.config.name} (Share Root)`
      : `${this.session.config.name} / ${this.relPath}`;
    titleWrap.createEl("h3", {
      text: isRoot ? this.session.config.name : this.relPath.split("/").pop() || this.relPath,
      cls: "p2p-modal-title",
    });
    titleWrap.createDiv({ text: breadcrumb, cls: "p2p-muted" });

    const manageBtn = header.createEl("button", {
      text: "Open Share Manager",
      cls: "p2p-btn-subtle",
    });
    manageBtn.onclick = () => {
      this.close();
      new ManageShareModal(this.app, this.plugin, this.session).open();
    };

    const myPubKeyId = this.plugin.settings.identity?.pubKeyId || "";
    const myPerm = this.session.ledger.getEffectivePathPermission(myPubKeyId, this.relPath);
    const roots = this.session.ledger.getChildren(null);

    if (roots.length === 0) {
      contentEl.createDiv({ text: "Waiting for ledger sync...", cls: "p2p-muted" });
      return;
    }

    const totalActive = this.session.ledger
      .getMembers()
      .filter((m) => this.session.ledger.isActiveMember(m.pubKeyId)).length;
    if (totalActive > 4) {
      const search = contentEl.createEl("input", {
        type: "text",
        value: this.searchQuery,
        placeholder: "Filter members...",
        cls: "p2p-search-input",
      });
      search.oninput = () => {
        this.searchQuery = search.value;
        this.render();
      };
    }

    const list = contentEl.createDiv({ cls: "p2p-perm-list" });
    const revokedMembers: MemberState[] = [];

    for (const r of roots) {
      this.renderMemberBranch(list, r, 0, myPubKeyId, myPerm, revokedMembers);
    }

    if (revokedMembers.length > 0) {
      const toggleRevoked = contentEl.createEl("button", {
        text: `${this.showRevoked ? "Hide" : "Show"} Revoked (${revokedMembers.length})`,
        cls: "p2p-btn-subtle p2p-btn-muted",
      });
      toggleRevoked.style.marginTop = "10px";
      toggleRevoked.onclick = () => {
        this.showRevoked = !this.showRevoked;
        this.render();
      };

      if (this.showRevoked) {
        const revList = contentEl.createDiv({ cls: "p2p-perm-list" });
        for (const m of revokedMembers) {
          const row = revList.createDiv({ cls: "p2p-perm-card" });
          const alias = this.plugin.settings.contacts.find((c) => c.pubKeyId === m.pubKeyId)?.name;
          row.createDiv({
            text: `${alias || m.name || "Peer"} (${m.pubKeyId.slice(0, 8)}) · REVOKED`,
            cls: "p2p-muted",
          });
        }
      }
    }
  }

  private renderMemberBranch(
    container: HTMLElement,
    member: MemberState,
    depth: number,
    myPubKeyId: string,
    myPerm: PathPerm,
    revokedOut: MemberState[]
  ) {
    const active = this.session.ledger.isActiveMember(member.pubKeyId);
    if (!active) {
      revokedOut.push(member);
      for (const child of this.session.ledger.getChildren(member.pubKeyId)) {
        this.renderMemberBranch(container, child, depth + 1, myPubKeyId, myPerm, revokedOut);
      }
      return;
    }

    const localAlias = this.plugin.settings.contacts.find((c) => c.pubKeyId === member.pubKeyId)?.name;
    const displayName = localAlias || member.name || "Peer";
    const q = this.searchQuery.trim().toLowerCase();
    const matchesSearch = !q || displayName.toLowerCase().includes(q);

    if (matchesSearch) {
      const eff = this.session.ledger.getEffectivePathPermission(member.pubKeyId, this.relPath);
      const explicit = member.pathRules.get(this.relPath);
      const isOwner = member.pubKeyId === this.session.config.ownerPubKeyId;
      const canManage = this.session.ledger.canManage(myPubKeyId, member.pubKeyId);

      const card = container.createDiv({ cls: "p2p-perm-card" });
      card.style.marginLeft = `${depth * 14}px`;

      const top = card.createDiv({ cls: "p2p-perm-top" });
      const nameCol = top.createDiv({ cls: "p2p-perm-name-col" });
      nameCol.createSpan({ text: displayName, cls: "p2p-share-name" });
      if (member.pubKeyId === myPubKeyId) {
        nameCol.createSpan({ text: "you", cls: "p2p-key-pill" });
      }

      const statusCol = top.createDiv({ cls: "p2p-badges" });
      if (isOwner) {
        statusCol.createSpan({ text: "OWNER · WRITE", cls: "p2p-badge p2p-badge-owner" });
      } else {
        const effClass =
          eff === "write" ? "p2p-badge-editor" : eff === "read" ? "p2p-badge-reader" : "p2p-badge-none";
        const effLabel = eff === "none" ? "NO ACCESS" : eff.toUpperCase();
        statusCol.createSpan({ text: effLabel, cls: `p2p-badge ${effClass}` });
        statusCol.createSpan({
          text: explicit ? "custom" : "inherited",
          cls: "p2p-source-tag",
        });
      }

      if (canManage) {
        const pillBar = card.createDiv({ cls: "p2p-pill-bar" });
        const currentChoice: ExplicitPathRule = explicit ?? "inherit";
        const options: Array<{ val: ExplicitPathRule; label: string; enabled: boolean }> = [
          { val: "inherit", label: "Inherit", enabled: true },
          { val: "none", label: "No Access", enabled: true },
          { val: "read", label: "Read", enabled: myPerm === "read" || myPerm === "write" },
          { val: "write", label: "Write", enabled: myPerm === "write" },
        ];

        for (const opt of options) {
          const btn = pillBar.createEl("button", {
            text: opt.label,
            cls: `p2p-pill-btn${currentChoice === opt.val ? " is-active" : ""}`,
          });
          btn.disabled = !opt.enabled;
          btn.onclick = async () => {
            if (currentChoice === opt.val) return;
            try {
              await this.session.setPathPermission(member.pubKeyId, this.relPath, opt.val);
              this.render();
            } catch (err) {
              new Notice(err instanceof Error ? err.message : "Failed to update permission.");
            }
          };
        }
      }
    }

    for (const child of this.session.ledger.getChildren(member.pubKeyId)) {
      this.renderMemberBranch(container, child, depth + 1, myPubKeyId, myPerm, revokedOut);
    }
  }
}

export class ManageShareModal extends Modal {
  private activeTab: "members" | "folders" | "add" = "members";
  private addMode: "contacts" | "paste" = "contacts";
  private pastedKey = "";
  private customNickname = "";
  private saveToContacts = true;
  private collapsed = new Set<string>();
  private selectedMemberId: string | null = null;
  private confirmRevokeId: string | null = null;
  private pathFilter = "";
  private grantPathInput = ".";
  private grantPermChoice: PathPerm = "read";

  constructor(app: App, private plugin: P2PCollabPlugin, private session: ShareSession) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass("p2p-modal-wide");
    if (this.plugin.settings.contacts.length === 0) {
      this.addMode = "paste";
    }
    this.render();
  }

  private render() {
    const { contentEl } = this;
    contentEl.empty();

    const myPubKeyId = this.plugin.settings.identity?.pubKeyId || "";
    const isActive = this.session.ledger.isActiveMember(myPubKeyId);
    const activeCount = this.session.ledger
      .getMembers()
      .filter((m) => this.session.ledger.isActiveMember(m.pubKeyId)).length;

    // Header
    const header = contentEl.createDiv({ cls: "p2p-modal-header" });
    const titleWrap = header.createDiv();
    titleWrap.createEl("h3", { text: this.session.config.name, cls: "p2p-modal-title" });
    titleWrap.createDiv({
      text: `${this.session.config.type === "folder" ? "Folder" : "File"} · ${this.session.config.localPath || "unmounted"} · ${this.session.getPeerCount()} peer(s) live`,
      cls: "p2p-muted",
    });

    // Clean Tabs
    const tabBar = contentEl.createDiv({ cls: "p2p-tab-bar" });
    const tabs: Array<{ id: "members" | "folders" | "add"; label: string; show: boolean }> = [
      { id: "members", label: `Members (${activeCount})`, show: true },
      { id: "folders", label: "Folders & Files", show: true },
      { id: "add", label: "+ Add Member", show: isActive },
    ];
    for (const t of tabs) {
      if (!t.show) continue;
      const btn = tabBar.createEl("button", {
        text: t.label,
        cls: `p2p-tab-btn${this.activeTab === t.id ? " is-active" : ""}`,
      });
      btn.onclick = () => {
        this.activeTab = t.id;
        this.render();
      };
    }

    if (this.activeTab === "members") {
      this.renderMembersTab(contentEl, myPubKeyId);
    } else if (this.activeTab === "folders") {
      this.renderFoldersTab(contentEl, myPubKeyId);
    } else {
      this.renderAddMemberTab(contentEl);
    }
  }

  private renderMembersTab(contentEl: HTMLElement, myPubKeyId: string) {
    const roots = this.session.ledger.getChildren(null);
    if (roots.length === 0) {
      contentEl.createDiv({ text: "Waiting for ledger sync...", cls: "p2p-muted" });
      return;
    }

    contentEl.createDiv({
      text: "Click any member to view or edit their folder/file access.",
      cls: "p2p-muted",
    });

    const treeEl = contentEl.createDiv({ cls: "p2p-tree" });
    treeEl.style.marginTop = "8px";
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
    const isActive = this.session.ledger.isActiveMember(member.pubKeyId);
    const isSelected = this.selectedMemberId === member.pubKeyId;
    const canManage = this.session.ledger.canManage(myPubKeyId, member.pubKeyId);
    const isOwner = member.pubKeyId === this.session.config.ownerPubKeyId;

    const wrap = container.createDiv({ cls: "p2p-tree-branch" });
    wrap.style.marginLeft = `${depth * 14}px`;

    const row = wrap.createDiv({ cls: `p2p-tree-row${isSelected ? " is-selected" : ""}` });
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
    const nameLine = info.createDiv({ cls: "p2p-perm-name-col" });
    nameLine.createSpan({
      text: localAlias || member.name || "Peer",
      cls: isActive ? "p2p-share-name" : "p2p-muted",
    });
    if (member.pubKeyId === myPubKeyId) {
      nameLine.createSpan({ text: "you", cls: "p2p-key-pill" });
    }

    info.createDiv({
      text: this.session.ledger.getMemberSummaryLabel(member.pubKeyId),
      cls: "p2p-muted",
    });

    const toggleExpand = () => {
      this.selectedMemberId = isSelected ? null : member.pubKeyId;
      this.render();
    };
    info.onclick = toggleExpand;

    const controls = row.createDiv({ cls: "p2p-actions-row" });
    if (!isOwner) {
      const accessBtn = controls.createEl("button", {
        text: isSelected ? "Hide Access" : "Access",
        cls: "p2p-btn-subtle",
      });
      accessBtn.onclick = toggleExpand;
    }

    if (canManage && isActive) {
      const confirming = this.confirmRevokeId === member.pubKeyId;
      const revokeBtn = controls.createEl("button", {
        text: confirming ? "Confirm?" : "Revoke",
        cls: confirming ? "p2p-btn-danger" : "p2p-btn-subtle p2p-btn-muted",
      });
      revokeBtn.onclick = async () => {
        if (!confirming) {
          this.confirmRevokeId = member.pubKeyId;
          this.render();
          window.setTimeout(() => {
            if (this.confirmRevokeId === member.pubKeyId) {
              this.confirmRevokeId = null;
              this.render();
            }
          }, 3000);
          return;
        }
        this.confirmRevokeId = null;
        await this.session.revokeMember(member.pubKeyId);
        await this.plugin.cancelOffersForPeer(this.session.config.shareId, member.pubKeyId);
        if (this.selectedMemberId === member.pubKeyId) this.selectedMemberId = null;
        this.render();
      };
    }

    // Inline expanded access panel right under the clicked member!
    if (isSelected && !isOwner) {
      this.renderMemberAccessPanel(wrap, member.pubKeyId, myPubKeyId);
    }

    if (hasChildren && !isCollapsed) {
      for (const child of children) {
        this.renderTreeNode(container, child, depth + 1, myPubKeyId);
      }
    }
  }

  private isFolderRelPath(relPath: string): boolean {
    if (relPath === ".") return this.session.config.type === "folder";
    const abs = this.app.vault.getAbstractFileByPath(this.session.resolveVaultPath(relPath));
    return abs instanceof TFolder;
  }

  private renderMemberAccessPanel(container: HTMLElement, targetId: string, myPubKeyId: string) {
    const member = this.session.ledger.getMember(targetId);
    if (!member) return;

    const panel = container.createDiv({ cls: "p2p-access-panel" });
    const canManage = this.session.ledger.canManage(myPubKeyId, targetId);
    const isActive = this.session.ledger.isActiveMember(targetId);

    const rules = this.session.ledger.getExplicitRules(targetId);
    if (rules.length === 0) {
      panel.createDiv({
        text: "No access yet — grant a folder or file below.",
        cls: "p2p-muted",
      });
    } else {
      for (const r of rules) {
        const line = panel.createDiv({ cls: "p2p-access-rule-row" });
        const isDir = this.isFolderRelPath(r.scopePath);
        const pathLabel =
          r.scopePath === "."
            ? "Entire Share (.)"
            : `${isDir ? "[Folder]" : "[File]"} ${r.scopePath}`;
        const eff = this.session.ledger.getEffectivePathPermission(targetId, r.scopePath);

        const txt = line.createDiv();
        txt.createDiv({ text: pathLabel, cls: "p2p-rule-path" });
        txt.createDiv({
          text: eff === r.perm ? `Access: ${eff.toUpperCase()}` : `Rule: ${r.perm.toUpperCase()} (capped to ${eff.toUpperCase()})`,
          cls: "p2p-muted",
        });

        if (canManage && isActive) {
          const actions = line.createDiv({ cls: "p2p-pill-bar" });
          const myPathPerm = this.session.ledger.getEffectivePathPermission(myPubKeyId, r.scopePath);

          const readBtn = actions.createEl("button", {
            text: "Read",
            cls: `p2p-pill-btn${r.perm === "read" ? " is-active" : ""}`,
          });
          readBtn.disabled = myPathPerm === "none";
          readBtn.onclick = async () => {
            await this.session.setPathPermission(targetId, r.scopePath, "read");
            this.render();
          };

          const writeBtn = actions.createEl("button", {
            text: "Write",
            cls: `p2p-pill-btn${r.perm === "write" ? " is-active" : ""}`,
          });
          writeBtn.disabled = myPathPerm !== "write";
          writeBtn.onclick = async () => {
            await this.session.setPathPermission(targetId, r.scopePath, "write");
            this.render();
          };

          const noneBtn = actions.createEl("button", {
            text: "Block",
            cls: `p2p-pill-btn${r.perm === "none" ? " is-active" : ""}`,
          });
          noneBtn.onclick = async () => {
            await this.session.setPathPermission(targetId, r.scopePath, "none");
            this.render();
          };

          const remBtn = actions.createEl("button", {
            text: "Remove",
            cls: "p2p-btn-subtle p2p-btn-muted",
          });
          remBtn.onclick = async () => {
            await this.session.setPathPermission(targetId, r.scopePath, "inherit");
            this.render();
          };
        }
      }
    }

    if (canManage && isActive) {
      const allPaths = this.session
        .getAllShareRelPaths()
        .filter((p) => this.session.ledger.getEffectivePathPermission(myPubKeyId, p) !== "none");

      // Sort folders before files
      allPaths.sort((a, b) => {
        if (a === ".") return -1;
        if (b === ".") return 1;
        const aDir = this.isFolderRelPath(a);
        const bDir = this.isFolderRelPath(b);
        if (aDir !== bDir) return aDir ? -1 : 1;
        return a.localeCompare(b);
      });

      if (allPaths.length > 0 && !allPaths.includes(this.grantPathInput)) {
        this.grantPathInput = allPaths[0];
      }

      const grantBox = panel.createDiv({ cls: "p2p-grant-box" });
      grantBox.createDiv({ text: "Grant Folder or File", cls: "p2p-section-header" });

      const controlsRow = grantBox.createDiv({ cls: "p2p-grant-controls" });
      const pathSelect = controlsRow.createEl("select", { cls: "dropdown p2p-grant-select" });
      for (const p of allPaths) {
        const label =
          p === "."
            ? "Entire Share (.)"
            : `${this.isFolderRelPath(p) ? "[Folder]" : "[File]"} ${p}`;
        const opt = pathSelect.createEl("option", { value: p, text: label });
        if (p === this.grantPathInput) opt.selected = true;
      }

      const permSelect = controlsRow.createEl("select", { cls: "dropdown" });
      const syncPermOptions = () => {
        permSelect.empty();
        const myPerm = this.session.ledger.getEffectivePathPermission(myPubKeyId, this.grantPathInput);
        if (myPerm === "read" || myPerm === "write") {
          permSelect.createEl("option", { value: "read", text: "Read" });
        }
        if (myPerm === "write") {
          permSelect.createEl("option", { value: "write", text: "Write" });
        }
        permSelect.createEl("option", { value: "none", text: "No Access" });
        if (this.grantPermChoice === "write" && myPerm !== "write") {
          this.grantPermChoice = "read";
        }
        permSelect.value = this.grantPermChoice;
      };
      syncPermOptions();

      pathSelect.onchange = () => {
        this.grantPathInput = pathSelect.value;
        syncPermOptions();
      };
      permSelect.onchange = () => {
        this.grantPermChoice = permSelect.value as PathPerm;
      };

      const grantBtn = controlsRow.createEl("button", { text: "Grant", cls: "mod-cta" });
      grantBtn.onclick = async () => {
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
      };
    }
  }

  private renderFoldersTab(contentEl: HTMLElement, myPubKeyId: string) {
    const search = contentEl.createEl("input", {
      type: "text",
      value: this.pathFilter,
      placeholder: "Filter folders or files...",
      cls: "p2p-search-input",
    });
    search.oninput = () => {
      this.pathFilter = search.value;
      this.render();
    };

    const q = this.pathFilter.trim().toLowerCase();
    const paths = this.session
      .getAllShareRelPaths()
      .filter((p) => {
        if (this.session.ledger.getEffectivePathPermission(myPubKeyId, p) === "none") return false;
        if (!q) return true;
        return p.toLowerCase().includes(q) || (p === "." && "entire share root".includes(q));
      })
      .sort((a, b) => {
        if (a === ".") return -1;
        if (b === ".") return 1;
        const aDir = this.isFolderRelPath(a);
        const bDir = this.isFolderRelPath(b);
        if (aDir !== bDir) return aDir ? -1 : 1;
        return a.localeCompare(b);
      });

    const list = contentEl.createDiv({ cls: "p2p-perm-list" });
    list.style.marginTop = "8px";
    if (paths.length === 0) {
      list.createDiv({ text: "No matching folders or files.", cls: "p2p-muted" });
      return;
    }

    const activeMembers = this.session.ledger
      .getMembers()
      .filter((m) => this.session.ledger.isActiveMember(m.pubKeyId) && m.pubKeyId !== this.session.config.ownerPubKeyId);

    for (const relPath of paths) {
      const row = list.createDiv({ cls: "p2p-folder-row" });
      const isDir = this.isFolderRelPath(relPath);
      const left = row.createDiv();
      left.createDiv({
        text: relPath === "." ? "Entire Share (.)" : `${isDir ? "[Folder]" : "[File]"} ${relPath}`,
        cls: "p2p-rule-path",
      });

      const withAccess = activeMembers.filter(
        (m) => this.session.ledger.getEffectivePathPermission(m.pubKeyId, relPath) !== "none"
      ).length;
      left.createDiv({
        text: `${withAccess} of ${activeMembers.length} member(s) have access`,
        cls: "p2p-muted",
      });

      const editBtn = row.createEl("button", { text: "Permissions", cls: "p2p-btn-subtle" });
      editBtn.onclick = () => {
        this.close();
        new PathPermissionsModal(this.app, this.plugin, this.session, relPath).open();
      };
    }
  }

  private renderAddMemberTab(contentEl: HTMLElement) {
    const contacts = this.plugin.settings.contacts;
    contentEl.createDiv({
      text: "New members start with No Access until you grant them folders or files.",
      cls: "p2p-muted",
    });

    if (contacts.length > 0) {
      const modeBar = contentEl.createDiv({ cls: "p2p-pill-bar" });
      modeBar.style.marginTop = "10px";

      const fromContactsBtn = modeBar.createEl("button", {
        text: `Saved Contacts (${contacts.length})`,
        cls: `p2p-pill-btn${this.addMode === "contacts" ? " is-active" : ""}`,
      });
      fromContactsBtn.onclick = () => {
        this.addMode = "contacts";
        this.render();
      };

      const pasteBtn = modeBar.createEl("button", {
        text: "Paste New Key",
        cls: `p2p-pill-btn${this.addMode === "paste" ? " is-active" : ""}`,
      });
      pasteBtn.onclick = () => {
        this.addMode = "paste";
        this.render();
      };
    }

    if (this.addMode === "contacts" && contacts.length > 0) {
      const list = contentEl.createDiv({ cls: "p2p-perm-list" });
      list.style.marginTop = "10px";
      for (const c of contacts) {
        const already = this.session.ledger.isActiveMember(c.pubKeyId);
        const row = list.createDiv({ cls: "p2p-folder-row" });
        const info = row.createDiv();
        info.createDiv({ text: c.name, cls: "p2p-rule-path" });
        info.createDiv({ text: `Key: ${c.pubKeyId.slice(0, 12)}...`, cls: "p2p-muted" });

        const btn = row.createEl("button", {
          text: already ? "Already Added" : "Add",
          cls: already ? "p2p-btn-subtle" : "mod-cta p2p-btn-subtle",
        });
        btn.disabled = already;
        btn.onclick = async () => {
          const bundle = {
            v: 1 as const,
            pubKeyId: c.pubKeyId,
            name: c.name,
            signingPublicJwk: c.signingPublicJwk,
            ecdhPublicJwk: c.ecdhPublicJwk,
          };
          await this.session.addMemberByKey(bundle, c.name);
          await this.plugin.queueOfferForPeer(this.session, bundle);
          this.selectedMemberId = bundle.pubKeyId;
          this.activeTab = "members";
          new Notice(`Added ${c.name}. Choose folders/files to grant them.`);
          this.render();
        };
      }
      return;
    }

    // Paste New Key form
    new Setting(contentEl)
      .setName("Friend's Public Key")
      .addTextArea((t) =>
        t
          .setPlaceholder("p2p-key:...")
          .setValue(this.pastedKey)
          .onChange((v) => (this.pastedKey = v.trim()))
      );

    new Setting(contentEl)
      .setName("Nickname (optional)")
      .addText((t) =>
        t
          .setPlaceholder("Use name from key")
          .setValue(this.customNickname)
          .onChange((v) => (this.customNickname = v.trim()))
      );

    new Setting(contentEl)
      .setName("Save to Contacts")
      .addToggle((t) => t.setValue(this.saveToContacts).onChange((v) => (this.saveToContacts = v)))
      .addButton((b) =>
        b
          .setButtonText("Add Member")
          .setCta()
          .onClick(async () => {
            try {
              const bundle = decodeKeyBundle(this.pastedKey);
              if (this.saveToContacts) {
                await this.plugin.saveContact(bundle, this.customNickname);
              }
              await this.session.addMemberByKey(bundle, this.customNickname);
              await this.plugin.queueOfferForPeer(this.session, bundle);
              this.selectedMemberId = bundle.pubKeyId;
              this.activeTab = "members";
              new Notice(`Added ${this.customNickname || bundle.name}. Choose folders/files to grant them.`);
              this.pastedKey = "";
              this.customNickname = "";
              this.render();
            } catch (err) {
              new Notice(err instanceof Error ? err.message : "Invalid public key.");
            }
          })
      );
  }
}
