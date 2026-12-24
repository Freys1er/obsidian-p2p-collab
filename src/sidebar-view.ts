import { ItemView, Notice, TFile, TFolder, WorkspaceLeaf } from "obsidian";
import { decodeKeyBundle } from "./crypto";
import type { MemberState } from "./ledger";
import type P2PCollabPlugin from "./main";
import { KeyDisplayModal } from "./modals";
import type { ShareSession } from "./share-session";
import type {
  ExplicitPathRule,
  IncomingShare,
  PathPerm,
  ShareType,
  TransferItem,
} from "./types";

export const VIEW_TYPE_P2P_SHARES = "p2p-collab-shares";

export type SidebarRoute =
  | { page: "home" }
  | { page: "contacts" }
  | { page: "create"; path?: string; name?: string; type?: ShareType }
  | { page: "manage"; shareId: string; tab?: "members" | "folders" | "add" }
  | { page: "path-perms"; shareId: string; relPath: string; backTo?: "home" | "manage" };

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export class SharesSidebarView extends ItemView {
  private route: SidebarRoute = { page: "home" };

  // Home state
  private confirmRemoveId: string | null = null;
  private mountInputs = new Map<string, string>();

  // Create share state
  private createType: ShareType = "folder";
  private createPath = "";
  private createName = "";

  // Contacts state
  private contactKeyInput = "";
  private contactNicknameInput = "";
  private editingContactId: string | null = null;
  private editContactName = "";

  // Manage share state
  private manageTab: "members" | "folders" | "add" = "members";
  private addMode: "contacts" | "paste" = "contacts";
  private pastedKey = "";
  private customNickname = "";
  private saveToContacts = true;
  private collapsed = new Set<string>();
  private selectedMemberId: string | null = null;
  private confirmRevokeId: string | null = null;
  private folderFilter = "";
  private grantPathInput = ".";
  private grantPermChoice: PathPerm = "read";

  // Path permissions state
  private permMemberSearch = "";
  private showRevoked = false;

  constructor(leaf: WorkspaceLeaf, private plugin: P2PCollabPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_P2P_SHARES;
  }

  getDisplayText(): string {
    return "P2P Shares";
  }

  getIcon(): string {
    return "users";
  }

  async onOpen() {
    this.render();
  }

  public setRoute(route: SidebarRoute) {
    this.route = route;
    if (route.page === "create") {
      this.createType = route.type ?? "folder";
      this.createPath = route.path ?? "";
      this.createName = route.name ?? "";
    } else if (route.page === "manage") {
      if (route.tab) this.manageTab = route.tab;
      this.addMode = this.plugin.settings.contacts.length > 0 ? "contacts" : "paste";
      this.confirmRevokeId = null;
    } else if (route.page === "path-perms") {
      this.permMemberSearch = "";
      this.showRevoked = false;
    }
    this.render();
  }

  public refreshIfNotTyping() {
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      this.containerEl.contains(active) &&
      (active.tagName === "INPUT" || active.tagName === "TEXTAREA")
    ) {
      return;
    }
    this.render();
  }

  public render() {
    const container = this.containerEl.children[1] as HTMLElement;
    if (!container) return;
    container.empty();
    container.addClass("p2p-sidebar");

    if (this.route.page === "contacts") {
      this.renderContactsPage(container);
      return;
    }
    if (this.route.page === "create") {
      this.renderCreatePage(container);
      return;
    }
    if (this.route.page === "manage") {
      const shareId = this.route.shareId;
      const session = this.plugin.getSessions().find((s) => s.config.shareId === shareId);
      if (!session) {
        this.route = { page: "home" };
      } else {
        this.renderManagePage(container, session);
        return;
      }
    }
    if (this.route.page === "path-perms") {
      const shareId = this.route.shareId;
      const session = this.plugin.getSessions().find((s) => s.config.shareId === shareId);
      if (!session) {
        this.route = { page: "home" };
      } else {
        this.renderPathPermsPage(container, session, this.route.relPath, this.route.backTo ?? "home");
        return;
      }
    }

    this.renderHomePage(container);
  }

  private renderBackHeader(container: HTMLElement, title: string, onBack: () => void, subtitle?: string) {
    const nav = container.createDiv({ cls: "p2p-nav-bar" });
    const backBtn = nav.createEl("button", { text: "< Back", cls: "p2p-btn-subtle" });
    backBtn.onclick = onBack;

    const titleWrap = nav.createDiv({ cls: "p2p-nav-title-wrap" });
    titleWrap.createDiv({ text: title, cls: "p2p-identity-title" });
    if (subtitle) {
      titleWrap.createDiv({ text: subtitle, cls: "p2p-muted" });
    }
  }

  // ==================== HOME PAGE ====================
  private renderHomePage(container: HTMLElement) {
    const { settings } = this.plugin;

    const header = container.createDiv({ cls: "p2p-header" });
    const idRow = header.createDiv({ cls: "p2p-header-top" });
    idRow.createSpan({ text: settings.displayName || "Peer", cls: "p2p-identity-title" });
    idRow.createSpan({
      text: `${settings.identity?.pubKeyId.slice(0, 8) ?? "..."} · v${this.plugin.manifest.version}`,
      cls: "p2p-key-pill",
    });

    const idActions = header.createDiv({ cls: "p2p-link-row" });
    const copyKeyBtn = idActions.createEl("button", { text: "Copy Key", cls: "p2p-btn-subtle" });
    copyKeyBtn.onclick = async () => {
      const keyStr = this.plugin.getMyPublicKeyString();
      if (!keyStr) return;
      try {
        await navigator.clipboard.writeText(keyStr);
        new Notice("Copied your public key.");
      } catch {
        new KeyDisplayModal(this.app, "Your Public Key", keyStr).open();
      }
    };

    const contactsBtn = idActions.createEl("button", {
      text: `Contacts (${settings.contacts.length})`,
      cls: "p2p-btn-subtle",
    });
    contactsBtn.onclick = () => this.setRoute({ page: "contacts" });

    const actions = container.createDiv({ cls: "p2p-primary-actions" });
    const shareBtn = actions.createEl("button", {
      text: "+ New Share",
      cls: "mod-cta p2p-flex-btn",
    });
    shareBtn.onclick = () => this.setRoute({ page: "create" });

    if (settings.incomingShares.length > 0) {
      this.renderIncoming(container, settings.incomingShares);
    }

    const sessions = this.plugin.getSessions();
    const myPubKey = settings.identity?.pubKeyId;
    const owned = sessions.filter((s) => s.config.ownerPubKeyId === myPubKey);
    const joined = sessions.filter((s) => s.config.ownerPubKeyId !== myPubKey);

    this.renderSection(container, "Owned", owned, true);
    this.renderSection(container, "Joined", joined, false);
    this.renderTransfers(container, this.plugin.getTransfers());
  }

  private renderIncoming(container: HTMLElement, incoming: IncomingShare[]) {
    container.createDiv({ text: "Incoming", cls: "p2p-section-header" });
    const list = container.createDiv({ cls: "p2p-share-list" });

    for (const item of incoming) {
      const row = list.createDiv({ cls: "p2p-share-row" });
      const top = row.createDiv({ cls: "p2p-share-top" });
      top.createSpan({ text: item.payload.name, cls: "p2p-share-name" });
      top.createSpan({ text: "new", cls: "p2p-badge p2p-badge-editor" });

      row.createDiv({
        text: `From ${item.fromName} · ${item.payload.type === "folder" ? "Folder" : "File"}`,
        cls: "p2p-share-meta",
      });

      const defaultPath =
        this.mountInputs.get(item.payload.shareId) ??
        (item.payload.type === "folder"
          ? `Shared/${item.payload.name}`
          : `Shared/${item.payload.name}.md`);

      const input = row.createEl("input", {
        type: "text",
        value: defaultPath,
        cls: "p2p-mount-input",
      });
      input.oninput = () => this.mountInputs.set(item.payload.shareId, input.value);

      const controls = row.createDiv({ cls: "p2p-row-actions" });
      const acceptBtn = controls.createEl("button", {
        text: "Accept",
        cls: "mod-cta p2p-btn-subtle",
      });
      acceptBtn.onclick = () => {
        const mount = input.value.trim() || defaultPath;
        this.mountInputs.delete(item.payload.shareId);
        void this.plugin.acceptIncomingShare(item.payload.shareId, mount);
      };

      const declineBtn = controls.createEl("button", {
        text: "Decline",
        cls: "p2p-btn-subtle p2p-btn-muted",
      });
      declineBtn.onclick = () => void this.plugin.declineIncomingShare(item.payload.shareId);
    }
  }

  private renderSection(
    container: HTMLElement,
    title: string,
    sessions: ShareSession[],
    isOwner: boolean
  ) {
    container.createDiv({ text: title, cls: "p2p-section-header" });
    if (sessions.length === 0) {
      container.createDiv({ text: "None", cls: "p2p-empty" });
      return;
    }

    const list = container.createDiv({ cls: "p2p-share-list" });
    for (const s of sessions) {
      this.renderShareRow(list, s, isOwner);
    }
  }

  private renderShareRow(parent: HTMLElement, session: ShareSession, isOwner: boolean) {
    const row = parent.createDiv({ cls: "p2p-share-row" });

    const top = row.createDiv({ cls: "p2p-share-top" });
    const titleEl = top.createEl("a", {
      text: session.config.name,
      cls: "p2p-share-name",
    });
    titleEl.onclick = (e) => {
      e.preventDefault();
      this.openShareTarget(session.config.localPath, session.config.type);
    };

    const badges = top.createDiv({ cls: "p2p-badges" });
    const myPubKeyId = this.plugin.settings.identity?.pubKeyId || "";
    const hasWrite = session.ledger.hasAnyWritePermission(myPubKeyId);
    const roleClass = isOwner ? "owner" : hasWrite ? "editor" : "reader";
    const badgeText = isOwner ? "owner" : hasWrite ? "member" : "limited";
    badges.createSpan({ text: badgeText, cls: `p2p-badge p2p-badge-${roleClass}` });

    const peers = session.getPeerCount();
    const meta = row.createDiv({ cls: "p2p-share-meta" });
    meta.setText(
      `${session.config.type === "folder" ? "Folder" : "File"} · ${session.config.localPath || "unmounted"} · ${peers > 0 ? `${peers} online` : session.getSignalStatusLabel()}`
    );

    const controls = row.createDiv({ cls: "p2p-row-actions" });
    const manageBtn = controls.createEl("button", {
      text: "Manage",
      cls: "p2p-btn-subtle",
    });
    manageBtn.onclick = () =>
      this.setRoute({ page: "manage", shareId: session.config.shareId, tab: "members" });

    const isConfirming = this.confirmRemoveId === session.config.shareId;
    const removeBtn = controls.createEl("button", {
      text: isConfirming ? "Confirm?" : isOwner ? "Delete" : "Leave",
      cls: isConfirming ? "p2p-btn-danger" : "p2p-btn-subtle p2p-btn-muted",
    });
    removeBtn.onclick = () => {
      if (!isConfirming) {
        this.confirmRemoveId = session.config.shareId;
        this.render();
        window.setTimeout(() => {
          if (this.confirmRemoveId === session.config.shareId) {
            this.confirmRemoveId = null;
            this.render();
          }
        }, 3000);
        return;
      }
      this.confirmRemoveId = null;
      void this.plugin.removeShare(session.config.shareId);
    };
  }

  private renderTransfers(container: HTMLElement, transfers: TransferItem[]) {
    const headerRow = container.createDiv({ cls: "p2p-header-top" });
    headerRow.style.marginTop = "6px";
    headerRow.createDiv({ text: "Transfers", cls: "p2p-section-header" });

    const trBtns = headerRow.createDiv({ cls: "p2p-row-actions" });
    const rescanBtn = trBtns.createEl("button", {
      text: "Rescan",
      cls: "p2p-btn-subtle",
    });
    rescanBtn.onclick = () => void this.plugin.forceRescanAll();

    if (transfers.some((t) => t.status === "done")) {
      const clearBtn = trBtns.createEl("button", {
        text: "Clear",
        cls: "p2p-btn-subtle p2p-btn-muted",
      });
      clearBtn.onclick = () => this.plugin.clearCompletedTransfers();
    }

    if (transfers.length === 0) {
      container.createDiv({ text: "No recent requests", cls: "p2p-empty" });
      return;
    }

    const list = container.createDiv({ cls: "p2p-share-list" });
    for (const t of transfers) {
      const card = list.createDiv({ cls: "p2p-transfer-row" });
      const top = card.createDiv({ cls: "p2p-share-top" });
      top.createSpan({ text: t.fileName, cls: "p2p-transfer-name" });
      top.createSpan({
        text: t.direction === "upload" ? "UP" : "DOWN",
        cls: `p2p-badge ${t.direction === "upload" ? "p2p-badge-upload" : "p2p-badge-download"}`,
      });

      const pct =
        t.totalBytes > 0 ? Math.min(100, Math.round((t.completedBytes / t.totalBytes) * 100)) : 100;

      card.createDiv({
        text: `${t.targetLabel} · ${formatBytes(t.completedBytes)} / ${formatBytes(t.totalBytes)} (${pct}%)`,
        cls: "p2p-share-meta",
      });

      const track = card.createDiv({ cls: "p2p-progress-track" });
      const fill = track.createDiv({ cls: "p2p-progress-fill" });
      fill.style.width = `${pct}%`;
      if (t.status === "done") fill.addClass("is-done");
    }
  }

  // ==================== CREATE SHARE PAGE ====================
  private renderCreatePage(container: HTMLElement) {
    this.renderBackHeader(container, "New P2P Share", () => this.setRoute({ page: "home" }));

    const form = container.createDiv({ cls: "p2p-form-col" });
    form.createDiv({ text: "Type", cls: "p2p-field-label" });
    const typeBar = form.createDiv({ cls: "p2p-pill-bar" });
    for (const t of [
      { id: "folder" as const, label: "Folder" },
      { id: "note" as const, label: "Single File" },
    ]) {
      const b = typeBar.createEl("button", {
        text: t.label,
        cls: `p2p-pill-btn${this.createType === t.id ? " is-active" : ""}`,
      });
      b.onclick = () => {
        this.createType = t.id;
        this.render();
      };
    }

    form.createDiv({ text: "Vault Path", cls: "p2p-field-label" });
    const pathInput = form.createEl("input", {
      type: "text",
      value: this.createPath,
      placeholder: this.createType === "folder" ? "e.g. Server or Work/Project" : "e.g. Notes/Pitch.md",
      cls: "p2p-mount-input",
    });
    pathInput.oninput = () => (this.createPath = pathInput.value);

    // Quick pick top-level folders
    if (this.createType === "folder") {
      const rootFolders = this.app.vault
        .getAllLoadedFiles()
        .filter((f): f is TFolder => f instanceof TFolder && f.parent?.isRoot() === true && f.name !== ".obsidian" && f.name !== ".p2p-trash");
      if (rootFolders.length > 0) {
        const chips = form.createDiv({ cls: "p2p-pill-bar" });
        for (const f of rootFolders.slice(0, 8)) {
          const chip = chips.createEl("button", {
            text: f.path,
            cls: `p2p-pill-btn${this.createPath === f.path ? " is-active" : ""}`,
          });
          chip.onclick = () => {
            this.createPath = f.path;
            if (!this.createName) this.createName = f.name;
            this.render();
          };
        }
      }
    }

    form.createDiv({ text: "Share Name", cls: "p2p-field-label" });
    const nameInput = form.createEl("input", {
      type: "text",
      value: this.createName,
      placeholder: "Display name for this share",
      cls: "p2p-mount-input",
    });
    nameInput.oninput = () => (this.createName = nameInput.value);

    const submitBtn = form.createEl("button", {
      text: "Create Share",
      cls: "mod-cta",
    });
    submitBtn.style.marginTop = "6px";
    submitBtn.onclick = async () => {
      const cleanPath = this.createPath.trim();
      if (!cleanPath) {
        new Notice("Enter a folder or file path.");
        return;
      }
      if (!this.app.vault.getAbstractFileByPath(cleanPath)) {
        new Notice(`Path not found in vault: ${cleanPath}`);
        return;
      }
      const cleanName = this.createName.trim() || cleanPath;
      this.route = { page: "home" };
      await this.plugin.createShare(cleanName, this.createType, cleanPath);
    };
  }

  // ==================== CONTACTS PAGE ====================
  private renderContactsPage(container: HTMLElement) {
    this.renderBackHeader(container, "Contacts", () => this.setRoute({ page: "home" }));

    const form = container.createDiv({ cls: "p2p-form-col" });
    form.createDiv({ text: "Add Contact (Public Key)", cls: "p2p-field-label" });
    const keyBox = form.createEl("textarea", {
      cls: "p2p-invite-box",
      placeholder: "Paste friend's p2p-key:...",
    });
    keyBox.value = this.contactKeyInput;
    keyBox.rows = 3;
    keyBox.oninput = () => (this.contactKeyInput = keyBox.value);

    const nickInput = form.createEl("input", {
      type: "text",
      value: this.contactNicknameInput,
      placeholder: "Nickname (optional)",
      cls: "p2p-mount-input",
    });
    nickInput.oninput = () => (this.contactNicknameInput = nickInput.value);

    const saveBtn = form.createEl("button", { text: "Save Contact", cls: "mod-cta" });
    saveBtn.onclick = async () => {
      try {
        const bundle = decodeKeyBundle(this.contactKeyInput);
        const savedName = this.contactNicknameInput.trim() || bundle.name;
        await this.plugin.saveContact(bundle, this.contactNicknameInput);
        this.contactKeyInput = "";
        this.contactNicknameInput = "";
        new Notice(`Saved contact: ${savedName}`);
        this.render();
      } catch {
        new Notice("Invalid p2p-key:... string.");
      }
    };

    container.createDiv({ text: "Saved Contacts", cls: "p2p-section-header" });
    const contacts = this.plugin.settings.contacts;
    if (contacts.length === 0) {
      container.createDiv({ text: "No contacts saved yet.", cls: "p2p-empty" });
      return;
    }

    const list = container.createDiv({ cls: "p2p-share-list" });
    for (const c of contacts) {
      const row = list.createDiv({ cls: "p2p-share-row" });
      if (this.editingContactId === c.pubKeyId) {
        const inp = row.createEl("input", {
          type: "text",
          value: this.editContactName,
          cls: "p2p-mount-input",
        });
        inp.oninput = () => (this.editContactName = inp.value);
        inp.onkeydown = async (e) => {
          if (e.key === "Enter") {
            await this.plugin.renameContact(c.pubKeyId, this.editContactName);
            this.editingContactId = null;
            this.render();
          }
        };
        const ctrls = row.createDiv({ cls: "p2p-row-actions" });
        const save = ctrls.createEl("button", { text: "Save", cls: "mod-cta p2p-btn-subtle" });
        save.onclick = async () => {
          await this.plugin.renameContact(c.pubKeyId, this.editContactName);
          this.editingContactId = null;
          this.render();
        };
        const cancel = ctrls.createEl("button", { text: "Cancel", cls: "p2p-btn-subtle" });
        cancel.onclick = () => {
          this.editingContactId = null;
          this.render();
        };
      } else {
        row.createDiv({ text: c.name, cls: "p2p-share-name" });
        row.createDiv({ text: `Key: ${c.pubKeyId.slice(0, 12)}...`, cls: "p2p-share-meta" });
        const ctrls = row.createDiv({ cls: "p2p-row-actions" });
        const ren = ctrls.createEl("button", { text: "Rename", cls: "p2p-btn-subtle" });
        ren.onclick = () => {
          this.editingContactId = c.pubKeyId;
          this.editContactName = c.name;
          this.render();
        };
        const rem = ctrls.createEl("button", { text: "Remove", cls: "p2p-btn-subtle p2p-btn-muted" });
        rem.onclick = async () => {
          await this.plugin.removeContact(c.pubKeyId);
          this.render();
        };
      }
    }
  }

  // ==================== MANAGE SHARE PAGE ====================
  private renderManagePage(container: HTMLElement, session: ShareSession) {
    this.renderBackHeader(
      container,
      session.config.name,
      () => this.setRoute({ page: "home" }),
      `${session.config.localPath || "unmounted"} · ${session.getPeerCount()} peer(s) live · ${session.getSignalStatusLabel()}`
    );
    const syncRow = container.createDiv({ cls: "p2p-row-actions" });
    const syncBtn = syncRow.createEl("button", { text: "Sync / Reconnect", cls: "p2p-btn-subtle" });
    syncBtn.onclick = () => {
      session.reconnect();
      new Notice("Reconnecting peers...");
    };
    container.createDiv({ text: session.getDiagnostics(), cls: "p2p-share-meta" });

    const myPubKeyId = this.plugin.settings.identity?.pubKeyId || "";
    const isActive = session.ledger.isActiveMember(myPubKeyId);
    const activeCount = session.ledger
      .getMembers()
      .filter((m) => session.ledger.isActiveMember(m.pubKeyId)).length;

    const tabBar = container.createDiv({ cls: "p2p-tab-bar" });
    const tabs: Array<{ id: "members" | "folders" | "add"; label: string; show: boolean }> = [
      { id: "members", label: `Members (${activeCount})`, show: true },
      { id: "folders", label: "Folders", show: true },
      { id: "add", label: "+ Add", show: isActive },
    ];
    for (const t of tabs) {
      if (!t.show) continue;
      const btn = tabBar.createEl("button", {
        text: t.label,
        cls: `p2p-tab-btn${this.manageTab === t.id ? " is-active" : ""}`,
      });
      btn.onclick = () => {
        this.manageTab = t.id;
        this.render();
      };
    }

    if (this.manageTab === "members") {
      this.renderManageMembersTab(container, session, myPubKeyId);
    } else if (this.manageTab === "folders") {
      this.renderManageFoldersTab(container, session, myPubKeyId);
    } else {
      this.renderManageAddTab(container, session);
    }
  }

  private renderManageMembersTab(container: HTMLElement, session: ShareSession, myPubKeyId: string) {
    const roots = session.ledger.getChildren(null);
    if (roots.length === 0) {
      container.createDiv({ text: "Waiting for ledger sync...", cls: "p2p-muted" });
      return;
    }

    container.createDiv({
      text: "Tap any member to edit their folder/file access.",
      cls: "p2p-muted",
    });

    const treeEl = container.createDiv({ cls: "p2p-tree" });
    treeEl.style.marginTop = "6px";
    for (const root of roots) {
      this.renderTreeNode(treeEl, session, root, 0, myPubKeyId);
    }
  }

  private renderTreeNode(
    container: HTMLElement,
    session: ShareSession,
    member: MemberState,
    depth: number,
    myPubKeyId: string
  ) {
    const children = session.ledger.getChildren(member.pubKeyId);
    const hasChildren = children.length > 0;
    const isCollapsed = this.collapsed.has(member.pubKeyId);
    const isActive = session.ledger.isActiveMember(member.pubKeyId);
    const isSelected = this.selectedMemberId === member.pubKeyId;
    const canManage = session.ledger.canManage(myPubKeyId, member.pubKeyId);
    const isOwner = member.pubKeyId === session.config.ownerPubKeyId;

    const wrap = container.createDiv({ cls: "p2p-tree-branch" });
    wrap.style.marginLeft = `${depth * 10}px`;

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
      text: session.ledger.getMemberSummaryLabel(member.pubKeyId),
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
        text: isSelected ? "Hide" : "Access",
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
        await session.revokeMember(member.pubKeyId);
        await this.plugin.cancelOffersForPeer(session.config.shareId, member.pubKeyId);
        if (this.selectedMemberId === member.pubKeyId) this.selectedMemberId = null;
        this.render();
      };
    }

    if (isSelected && !isOwner) {
      this.renderMemberAccessPanel(wrap, session, member.pubKeyId, myPubKeyId);
    }

    if (hasChildren && !isCollapsed) {
      for (const child of children) {
        this.renderTreeNode(container, session, child, depth + 1, myPubKeyId);
      }
    }
  }

  private isFolderRelPath(session: ShareSession, relPath: string): boolean {
    if (relPath === ".") return session.config.type === "folder";
    const abs = this.app.vault.getAbstractFileByPath(session.resolveVaultPath(relPath));
    return abs instanceof TFolder;
  }

  private renderMemberAccessPanel(
    container: HTMLElement,
    session: ShareSession,
    targetId: string,
    myPubKeyId: string
  ) {
    const panel = container.createDiv({ cls: "p2p-access-panel" });
    const member = session.ledger.getMember(targetId);
    const canManage = session.ledger.canManage(myPubKeyId, targetId);
    const isActive = session.ledger.isActiveMember(targetId);

    if (member && member.parentPubKeyId) {
      const mgrBox = panel.createDiv({ cls: "p2p-grant-box" });
      mgrBox.style.marginTop = "0";
      mgrBox.style.paddingTop = "0";
      mgrBox.style.borderTop = "none";
      mgrBox.style.marginBottom = "8px";
      mgrBox.createDiv({ text: "Manager", cls: "p2p-section-header" });

      if (canManage && isActive) {
        const candidates = session.ledger.getValidManagerCandidates(myPubKeyId, targetId);
        candidates.sort((a, b) => {
          if (a.pubKeyId === myPubKeyId) return -1;
          if (b.pubKeyId === myPubKeyId) return 1;
          const aName = this.plugin.settings.contacts.find((c) => c.pubKeyId === a.pubKeyId)?.name || a.name;
          const bName = this.plugin.settings.contacts.find((c) => c.pubKeyId === b.pubKeyId)?.name || b.name;
          return aName.localeCompare(bName);
        });

        const mgrSelect = mgrBox.createEl("select", { cls: "dropdown p2p-full-select" });
        for (const c of candidates) {
          const alias = this.plugin.settings.contacts.find((x) => x.pubKeyId === c.pubKeyId)?.name;
          const baseName = alias || c.name || "Peer";
          const label = c.pubKeyId === myPubKeyId ? `${baseName} (You)` : baseName;
          const opt = mgrSelect.createEl("option", { value: c.pubKeyId, text: label });
          if (c.pubKeyId === member.parentPubKeyId) opt.selected = true;
        }

        mgrSelect.onchange = async () => {
          try {
            await session.reassignMemberManager(targetId, mgrSelect.value);
            this.render();
          } catch (err) {
            new Notice(err instanceof Error ? err.message : "Failed to change manager.");
            this.render();
          }
        };
      } else {
        const parent = session.ledger.getMember(member.parentPubKeyId);
        const parentAlias = parent
          ? this.plugin.settings.contacts.find((c) => c.pubKeyId === parent.pubKeyId)?.name || parent.name
          : "Unknown";
        mgrBox.createDiv({ text: parentAlias, cls: "p2p-muted" });
      }
    }

    const rules = session.ledger.getExplicitRules(targetId);
    if (rules.length === 0) {
      panel.createDiv({
        text: "No access yet — grant a folder or file below.",
        cls: "p2p-muted",
      });
    } else {
      for (const r of rules) {
        const line = panel.createDiv({ cls: "p2p-access-rule-row" });
        const isDir = this.isFolderRelPath(session, r.scopePath);
        const pathLabel =
          r.scopePath === "."
            ? "Entire Share (.)"
            : `${isDir ? "[Folder]" : "[File]"} ${r.scopePath}`;
        const eff = session.ledger.getEffectivePathPermission(targetId, r.scopePath);

        line.createDiv({ text: pathLabel, cls: "p2p-rule-path" });
        line.createDiv({
          text: eff === r.perm ? `Access: ${eff.toUpperCase()}` : `Rule: ${r.perm.toUpperCase()} (capped to ${eff.toUpperCase()})`,
          cls: "p2p-muted",
        });

        if (canManage && isActive) {
          const actions = line.createDiv({ cls: "p2p-pill-bar" });
          const myPathPerm = session.ledger.getEffectivePathPermission(myPubKeyId, r.scopePath);

          const readBtn = actions.createEl("button", {
            text: "Read",
            cls: `p2p-pill-btn${r.perm === "read" ? " is-active" : ""}`,
          });
          readBtn.disabled = myPathPerm === "none";
          readBtn.onclick = async () => {
            await session.setPathPermission(targetId, r.scopePath, "read");
            this.render();
          };

          const writeBtn = actions.createEl("button", {
            text: "Write",
            cls: `p2p-pill-btn${r.perm === "write" ? " is-active" : ""}`,
          });
          writeBtn.disabled = myPathPerm !== "write";
          writeBtn.onclick = async () => {
            await session.setPathPermission(targetId, r.scopePath, "write");
            this.render();
          };

          const noneBtn = actions.createEl("button", {
            text: "Block",
            cls: `p2p-pill-btn${r.perm === "none" ? " is-active" : ""}`,
          });
          noneBtn.onclick = async () => {
            await session.setPathPermission(targetId, r.scopePath, "none");
            this.render();
          };

          const remBtn = actions.createEl("button", {
            text: "Remove",
            cls: "p2p-btn-subtle p2p-btn-muted",
          });
          remBtn.onclick = async () => {
            await session.setPathPermission(targetId, r.scopePath, "inherit");
            this.render();
          };
        }
      }
    }

    if (canManage && isActive) {
      const allPaths = session
        .getAllShareRelPaths()
        .filter((p) => session.ledger.getEffectivePathPermission(myPubKeyId, p) !== "none");

      allPaths.sort((a, b) => {
        if (a === ".") return -1;
        if (b === ".") return 1;
        const aDir = this.isFolderRelPath(session, a);
        const bDir = this.isFolderRelPath(session, b);
        if (aDir !== bDir) return aDir ? -1 : 1;
        return a.localeCompare(b);
      });

      if (allPaths.length > 0 && !allPaths.includes(this.grantPathInput)) {
        this.grantPathInput = allPaths[0];
      }

      const grantBox = panel.createDiv({ cls: "p2p-grant-box" });
      grantBox.createDiv({ text: "Grant Folder or File", cls: "p2p-section-header" });

      const pathSelect = grantBox.createEl("select", { cls: "dropdown p2p-full-select" });
      for (const p of allPaths) {
        const label =
          p === "."
            ? "Entire Share (.)"
            : `${this.isFolderRelPath(session, p) ? "[Folder]" : "[File]"} ${p}`;
        const opt = pathSelect.createEl("option", { value: p, text: label });
        if (p === this.grantPathInput) opt.selected = true;
      }

      const row2 = grantBox.createDiv({ cls: "p2p-grant-controls" });
      const permSelect = row2.createEl("select", { cls: "dropdown p2p-flex-btn" });
      const syncPermOptions = () => {
        permSelect.empty();
        const myPerm = session.ledger.getEffectivePathPermission(myPubKeyId, this.grantPathInput);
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

      const grantBtn = row2.createEl("button", { text: "Grant", cls: "mod-cta" });
      grantBtn.onclick = async () => {
        try {
          await session.setPathPermission(targetId, this.grantPathInput, this.grantPermChoice);
          this.render();
        } catch (err) {
          new Notice(err instanceof Error ? err.message : "Cannot grant that permission.");
        }
      };
    }
  }

  private renderManageFoldersTab(container: HTMLElement, session: ShareSession, myPubKeyId: string) {
    const search = container.createEl("input", {
      type: "text",
      value: this.folderFilter,
      placeholder: "Filter folders or files...",
      cls: "p2p-search-input",
    });
    search.oninput = () => {
      this.folderFilter = search.value;
      this.render();
    };

    const q = this.folderFilter.trim().toLowerCase();
    const paths = session
      .getAllShareRelPaths()
      .filter((p) => {
        if (session.ledger.getEffectivePathPermission(myPubKeyId, p) === "none") return false;
        if (!q) return true;
        return p.toLowerCase().includes(q) || (p === "." && "entire share root".includes(q));
      })
      .sort((a, b) => {
        if (a === ".") return -1;
        if (b === ".") return 1;
        const aDir = this.isFolderRelPath(session, a);
        const bDir = this.isFolderRelPath(session, b);
        if (aDir !== bDir) return aDir ? -1 : 1;
        return a.localeCompare(b);
      });

    const list = container.createDiv({ cls: "p2p-perm-list" });
    list.style.marginTop = "8px";
    if (paths.length === 0) {
      list.createDiv({ text: "No matching folders or files.", cls: "p2p-muted" });
      return;
    }

    const activeMembers = session.ledger
      .getMembers()
      .filter((m) => session.ledger.isActiveMember(m.pubKeyId) && m.pubKeyId !== session.config.ownerPubKeyId);

    for (const relPath of paths) {
      const row = list.createDiv({ cls: "p2p-folder-row" });
      const isDir = this.isFolderRelPath(session, relPath);
      const left = row.createDiv();
      left.createDiv({
        text: relPath === "." ? "Entire Share (.)" : `${isDir ? "[Folder]" : "[File]"} ${relPath}`,
        cls: "p2p-rule-path",
      });

      const withAccess = activeMembers.filter(
        (m) => session.ledger.getEffectivePathPermission(m.pubKeyId, relPath) !== "none"
      ).length;
      left.createDiv({
        text: `${withAccess} of ${activeMembers.length} member(s) have access`,
        cls: "p2p-muted",
      });

      const editBtn = row.createEl("button", { text: "Permissions", cls: "p2p-btn-subtle" });
      editBtn.onclick = () =>
        this.setRoute({
          page: "path-perms",
          shareId: session.config.shareId,
          relPath,
          backTo: "manage",
        });
    }
  }

  private renderManageAddTab(container: HTMLElement, session: ShareSession) {
    const contacts = this.plugin.settings.contacts;
    container.createDiv({
      text: "New members start with No Access until you grant them folders or files.",
      cls: "p2p-muted",
    });

    if (contacts.length > 0) {
      const modeBar = container.createDiv({ cls: "p2p-pill-bar" });
      modeBar.style.marginTop = "8px";

      const fromContactsBtn = modeBar.createEl("button", {
        text: `Contacts (${contacts.length})`,
        cls: `p2p-pill-btn${this.addMode === "contacts" ? " is-active" : ""}`,
      });
      fromContactsBtn.onclick = () => {
        this.addMode = "contacts";
        this.render();
      };

      const pasteBtn = modeBar.createEl("button", {
        text: "Paste Key",
        cls: `p2p-pill-btn${this.addMode === "paste" ? " is-active" : ""}`,
      });
      pasteBtn.onclick = () => {
        this.addMode = "paste";
        this.render();
      };
    }

    if (this.addMode === "contacts" && contacts.length > 0) {
      const list = container.createDiv({ cls: "p2p-perm-list" });
      list.style.marginTop = "8px";
      for (const c of contacts) {
        const already = session.ledger.isActiveMember(c.pubKeyId);
        const row = list.createDiv({ cls: "p2p-folder-row" });
        const info = row.createDiv();
        info.createDiv({ text: c.name, cls: "p2p-rule-path" });
        info.createDiv({ text: `Key: ${c.pubKeyId.slice(0, 12)}...`, cls: "p2p-muted" });

        const btn = row.createEl("button", {
          text: already ? "Added" : "Add",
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
          await session.addMemberByKey(bundle, c.name);
          await this.plugin.queueOfferForPeer(session, bundle);
          this.selectedMemberId = bundle.pubKeyId;
          this.manageTab = "members";
          new Notice(`Added ${c.name}. Grant them folders/files below.`);
          this.render();
        };
      }
      return;
    }

    const form = container.createDiv({ cls: "p2p-form-col" });
    form.style.marginTop = "8px";
    const keyBox = form.createEl("textarea", {
      cls: "p2p-invite-box",
      placeholder: "Paste friend's p2p-key:...",
    });
    keyBox.value = this.pastedKey;
    keyBox.rows = 3;
    keyBox.oninput = () => (this.pastedKey = keyBox.value);

    const nickInput = form.createEl("input", {
      type: "text",
      value: this.customNickname,
      placeholder: "Nickname override (optional)",
      cls: "p2p-mount-input",
    });
    nickInput.oninput = () => (this.customNickname = nickInput.value);

    const saveRow = form.createEl("label", { cls: "p2p-check-row" });
    const chk = saveRow.createEl("input", { type: "checkbox" });
    chk.checked = this.saveToContacts;
    chk.onchange = () => (this.saveToContacts = chk.checked);
    saveRow.createSpan({ text: "Save to Contacts" });

    const addBtn = form.createEl("button", { text: "Add Member", cls: "mod-cta" });
    addBtn.onclick = async () => {
      try {
        const bundle = decodeKeyBundle(this.pastedKey);
        if (this.saveToContacts) {
          await this.plugin.saveContact(bundle, this.customNickname);
        }
        await session.addMemberByKey(bundle, this.customNickname);
        await this.plugin.queueOfferForPeer(session, bundle);
        this.selectedMemberId = bundle.pubKeyId;
        this.manageTab = "members";
        new Notice(`Added ${this.customNickname || bundle.name}. Grant them folders/files below.`);
        this.pastedKey = "";
        this.customNickname = "";
        this.render();
      } catch (err) {
        new Notice(err instanceof Error ? err.message : "Invalid public key.");
      }
    };
  }

  // ==================== PATH PERMISSIONS PAGE ====================
  private renderPathPermsPage(
    container: HTMLElement,
    session: ShareSession,
    relPath: string,
    backTo: "home" | "manage"
  ) {
    const isRoot = relPath === ".";
    const shortTitle = isRoot ? session.config.name : relPath.split("/").pop() || relPath;
    const breadcrumb = isRoot
      ? `${session.config.name} (Share Root)`
      : `${session.config.name} / ${relPath}`;

    this.renderBackHeader(
      container,
      shortTitle,
      () => {
        if (backTo === "manage") {
          this.setRoute({ page: "manage", shareId: session.config.shareId, tab: "folders" });
        } else {
          this.setRoute({ page: "home" });
        }
      },
      breadcrumb
    );

    const topTools = container.createDiv({ cls: "p2p-row-actions" });
    const openMgr = topTools.createEl("button", { text: "Manage Share", cls: "p2p-btn-subtle" });
    openMgr.onclick = () =>
      this.setRoute({ page: "manage", shareId: session.config.shareId, tab: "members" });

    const myPubKeyId = this.plugin.settings.identity?.pubKeyId || "";
    const myPerm = session.ledger.getEffectivePathPermission(myPubKeyId, relPath);
    const roots = session.ledger.getChildren(null);

    if (roots.length === 0) {
      container.createDiv({ text: "Waiting for ledger sync...", cls: "p2p-muted" });
      return;
    }

    const totalActive = session.ledger
      .getMembers()
      .filter((m) => session.ledger.isActiveMember(m.pubKeyId)).length;
    if (totalActive > 4) {
      const search = container.createEl("input", {
        type: "text",
        value: this.permMemberSearch,
        placeholder: "Filter members...",
        cls: "p2p-search-input",
      });
      search.oninput = () => {
        this.permMemberSearch = search.value;
        this.render();
      };
    }

    const list = container.createDiv({ cls: "p2p-perm-list" });
    const revokedMembers: MemberState[] = [];
    for (const r of roots) {
      this.renderPathPermMember(list, session, relPath, r, 0, myPubKeyId, myPerm, revokedMembers);
    }

    if (revokedMembers.length > 0) {
      const toggleRevoked = container.createEl("button", {
        text: `${this.showRevoked ? "Hide" : "Show"} Revoked (${revokedMembers.length})`,
        cls: "p2p-btn-subtle p2p-btn-muted",
      });
      toggleRevoked.onclick = () => {
        this.showRevoked = !this.showRevoked;
        this.render();
      };

      if (this.showRevoked) {
        const revList = container.createDiv({ cls: "p2p-perm-list" });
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

  private renderPathPermMember(
    container: HTMLElement,
    session: ShareSession,
    relPath: string,
    member: MemberState,
    depth: number,
    myPubKeyId: string,
    myPerm: PathPerm,
    revokedOut: MemberState[]
  ) {
    if (!session.ledger.isActiveMember(member.pubKeyId)) {
      revokedOut.push(member);
      for (const child of session.ledger.getChildren(member.pubKeyId)) {
        this.renderPathPermMember(container, session, relPath, child, depth + 1, myPubKeyId, myPerm, revokedOut);
      }
      return;
    }

    const localAlias = this.plugin.settings.contacts.find((c) => c.pubKeyId === member.pubKeyId)?.name;
    const displayName = localAlias || member.name || "Peer";
    const q = this.permMemberSearch.trim().toLowerCase();

    if (!q || displayName.toLowerCase().includes(q)) {
      const eff = session.ledger.getEffectivePathPermission(member.pubKeyId, relPath);
      const explicit = member.pathRules.get(relPath);
      const isOwner = member.pubKeyId === session.config.ownerPubKeyId;
      const canManage = session.ledger.canManage(myPubKeyId, member.pubKeyId);

      const card = container.createDiv({ cls: "p2p-perm-card" });
      card.style.marginLeft = `${depth * 10}px`;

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
        statusCol.createSpan({
          text: eff === "none" ? "NO ACCESS" : eff.toUpperCase(),
          cls: `p2p-badge ${effClass}`,
        });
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
              await session.setPathPermission(member.pubKeyId, relPath, opt.val);
              this.render();
            } catch (err) {
              new Notice(err instanceof Error ? err.message : "Failed to update permission.");
            }
          };
        }
      }
    }

    for (const child of session.ledger.getChildren(member.pubKeyId)) {
      this.renderPathPermMember(container, session, relPath, child, depth + 1, myPubKeyId, myPerm, revokedOut);
    }
  }

  private openShareTarget(localPath: string, type: "folder" | "note") {
    if (!localPath) return;
    if (type === "note") {
      const f = this.app.vault.getAbstractFileByPath(localPath);
      if (f instanceof TFile) {
        void this.app.workspace.getLeaf(false).openFile(f);
      }
      return;
    }
    const first = this.app.vault.getFiles().find((f) => f.path.startsWith(`${localPath}/`));
    if (first) {
      void this.app.workspace.getLeaf(false).openFile(first);
    } else {
      new Notice(`Folder: ${localPath}`);
    }
  }
}
