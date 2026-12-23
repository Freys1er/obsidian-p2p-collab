import { ItemView, Modal, Notice, TFile, WorkspaceLeaf } from "obsidian";
import type P2PCollabPlugin from "./main";
import { ContactsModal, CreateShareModal, ManageShareModal } from "./modals";
import type { IncomingShare, TransferItem } from "./types";

export const VIEW_TYPE_P2P_SHARES = "p2p-collab-shares";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export class SharesSidebarView extends ItemView {
  private confirmRemoveId: string | null = null;
  private mountInputs = new Map<string, string>();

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

  public render() {
    const container = this.containerEl.children[1] as HTMLElement;
    if (!container) return;
    container.empty();
    container.addClass("p2p-sidebar");

    const { settings } = this.plugin;

    // Identity header
    const header = container.createDiv({ cls: "p2p-header" });
    const idRow = header.createDiv({ cls: "p2p-header-top" });
    idRow.createSpan({
      text: settings.displayName || "Peer",
      cls: "p2p-identity-title",
    });
    idRow.createSpan({
      text: settings.identity?.pubKeyId.slice(0, 8) ?? "...",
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
        this.showCopyFallback("Your Public Key", keyStr);
      }
    };

    const contactsBtn = idActions.createEl("button", {
      text: `Contacts (${settings.contacts.length})`,
      cls: "p2p-btn-subtle",
    });
    contactsBtn.onclick = () => new ContactsModal(this.app, this.plugin).open();

    // Primary action
    const actions = container.createDiv({ cls: "p2p-primary-actions" });
    const shareBtn = actions.createEl("button", {
      text: "+ New Share",
      cls: "mod-cta p2p-flex-btn",
    });
    shareBtn.onclick = () => {
      new CreateShareModal(this.app, null, (name, type, localPath) =>
        this.plugin.createShare(name, type, localPath)
      ).open();
    };

    // Incoming shares pushed directly by owners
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
      input.oninput = () => {
        this.mountInputs.set(item.payload.shareId, input.value);
      };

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
    sessions: ReturnType<P2PCollabPlugin["getSessions"]>,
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

  private renderShareRow(
    parent: HTMLElement,
    session: ReturnType<P2PCollabPlugin["getSessions"]>[number],
    isOwner: boolean
  ) {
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
    const role = session.getMyRole() ?? (isOwner ? "owner" : "reader");
    badges.createSpan({ text: role, cls: `p2p-badge p2p-badge-${role}` });

    const peers = session.getPeerCount();
    const meta = row.createDiv({ cls: "p2p-share-meta" });
    meta.setText(
      `${session.config.type === "folder" ? "Folder" : "File"} · ${session.config.localPath || "unmounted"} · ${peers > 0 ? `${peers} online` : "offline"}`
    );

    const controls = row.createDiv({ cls: "p2p-row-actions" });
    const manageBtn = controls.createEl("button", {
      text: isOwner ? "Manage" : "Members",
      cls: "p2p-btn-subtle",
    });
    manageBtn.onclick = () => new ManageShareModal(this.app, this.plugin, session).open();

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

    if (transfers.some((t) => t.status === "done")) {
      const clearBtn = headerRow.createEl("button", {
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
