import {
  MarkdownView,
  Notice,
  Platform,
  Plugin,
  TFile,
  TFolder,
  WorkspaceLeaf,
  normalizePath,
} from "obsidian";
import { Compartment, EditorState, Extension, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import * as Y from "yjs";
import { yCollab } from "y-codemirror.next";
import { encodeKeyBundle, generateIdentity } from "./crypto";
import { InboxManager } from "./inbox";
import { liveMouseExtension } from "./mouse-cursor";
import { P2PSettingsTab } from "./settings-tab";
import { ShareSession } from "./share-session";
import { SharesSidebarView, SidebarRoute, VIEW_TYPE_P2P_SHARES } from "./sidebar-view";
import {
  DEFAULT_SETTINGS,
  KeyBackupFile,
  PluginSettings,
  ShareConfig,
  SignalingConfig,
  ShareType,
  TransferItem,
  UserKeyBundle,
} from "./types";

export default class P2PCollabPlugin extends Plugin {
  public settings: PluginSettings = { ...DEFAULT_SETTINGS };
  private collabCompartment = new Compartment();
  private sessions = new Map<string, ShareSession>();
  private transfers = new Map<string, TransferItem>();
  private boundViews = new WeakMap<EditorView, { key: string; filePath: string; canWrite: boolean }>();
  private forcingPreview = new WeakSet<WorkspaceLeaf>();
  private lastReadOnlyNotice = 0;
  private inbox: InboxManager | null = null;
  private statusEl: HTMLElement | null = null;
  private renderTimer: number | null = null;

  async onload() {
    await this.loadSettings();
    if (!this.settings.identity) {
      this.settings.identity = await generateIdentity();
      await this.saveSettings();
    }

    this.statusEl = this.addStatusBarItem();
    this.statusEl.setText("P2P: Ready");

    this.registerEditorExtension(this.collabCompartment.of([]));
    this.registerView(VIEW_TYPE_P2P_SHARES, (leaf) => new SharesSidebarView(leaf, this));
    this.addSettingTab(new P2PSettingsTab(this.app, this));

    this.patchMarkdownViewSwitchSafety();

    this.addRibbonIcon("users", "Open P2P Shares", () => void this.openSidebarRoute({ page: "home" }));

    this.addCommand({
      id: "p2p-open-sidebar",
      name: "Open P2P Shares Manager",
      callback: () => void this.openSidebarRoute({ page: "home" }),
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        for (const session of this.sessions.values()) {
          const clean = normalizePath(file.path);
          const root = normalizePath(session.config.localPath);
          const rel = clean === root ? "." : session.resolveRelPath(file.path);
          if (rel !== null) {
            const relScope = rel;
            menu.addItem((item) => {
              item
                .setTitle("P2P Permissions...")
                .setIcon("lock")
                .onClick(() => {
                  void this.openSidebarRoute({
                    page: "path-perms",
                    shareId: session.config.shareId,
                    relPath: relScope,
                    backTo: "home",
                  });
                });
            });
            break;
          }
        }

        menu.addItem((item) => {
          item
            .setTitle("Share via P2P...")
            .setIcon("users")
            .onClick(() => {
              const type: ShareType = file instanceof TFolder ? "folder" : "note";
              const name = file instanceof TFile ? file.basename : file.name || "Shared Vault";
              void this.openSidebarRoute({
                page: "create",
                path: file.path,
                name,
                type,
              });
            });
        });
      })
    );

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => void this.rebindAllEditors())
    );
    this.registerEvent(
      this.app.workspace.on("file-open", () => void this.rebindAllEditors())
    );
    this.registerEvent(
      this.app.workspace.on("layout-change", () => void this.rebindAllEditors())
    );

    this.registerEvent(
      this.app.vault.on("create", (f) => {
        if (f instanceof TFile) {
          for (const s of this.sessions.values()) void s.handleLocalFileCreateOrModify(f);
        }
      })
    );
    this.registerEvent(
      this.app.vault.on("modify", (f) => {
        if (f instanceof TFile) {
          for (const s of this.sessions.values()) void s.handleLocalFileCreateOrModify(f);
        }
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (f) => {
        for (const s of this.sessions.values()) void s.handleLocalFileDelete(f.path);
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => {
        if (f instanceof TFile) {
          for (const s of this.sessions.values()) void s.handleLocalFileRename(f, oldPath);
        }
      })
    );

    this.startInbox();

    this.app.workspace.onLayoutReady(() => {
      if (Platform.isMobile && this.app.workspace.getLeavesOfType(VIEW_TYPE_P2P_SHARES).length === 0) {
        const leaf = this.app.workspace.getLeftLeaf(false);
        if (leaf) {
          void leaf.setViewState({ type: VIEW_TYPE_P2P_SHARES, active: false });
        }
      }
      this.inbox?.start();
      for (const cfg of this.settings.shares) {
        void this.startSession(cfg);
      }
      void this.rebindAllEditors();
    });
  }

  onunload() {
    if (this.renderTimer !== null) clearTimeout(this.renderTimer);
    this.inbox?.destroy();
    this.inbox = null;
    for (const s of this.sessions.values()) s.destroy();
    this.sessions.clear();
  }

  public getSignalingConfig(): SignalingConfig {
    return {
      mode: "auto",
      cfUrl: "wss://obsidian-p2p-signaling.freyster-dev.workers.dev",
      nostrRelays: [
        "wss://nos.lol",
        "wss://relay.primal.net",
        "wss://relay.damus.io",
        "wss://relay.nostr.band",
      ],
    };
  }

  public async applySignalingSettings() {
    for (const cfg of this.settings.shares) {
      cfg.signalingUrl = this.settings.signalingUrl;
    }
    await this.saveSettings();
    this.inbox?.reconnectAll();
    for (const s of this.sessions.values()) {
      s.reconnect();
    }
    this.refreshSidebars();
    new Notice("Updated signaling network & reconnecting...");
  }

  private startInbox() {
    this.inbox?.destroy();
    if (!this.settings.identity) return;
    this.inbox = new InboxManager(
      () => this.getSignalingConfig(),
      this.settings.identity,
      () => this.settings.displayName || "Peer",
      () => this.settings.pendingOffers,
      async (incoming) => {
        if (
          this.sessions.has(incoming.payload.shareId) ||
          this.settings.incomingShares.some((x) => x.payload.shareId === incoming.payload.shareId)
        ) {
          return;
        }
        this.settings.incomingShares.push(incoming);
        await this.saveSettings();
        this.scheduleSidebarRefresh();
        new Notice(`Incoming P2P share "${incoming.payload.name}" from ${incoming.fromName}`);
      },
      async (shareId, targetPubKeyId) => {
        this.settings.pendingOffers = this.settings.pendingOffers.filter(
          (o) => !(o.shareId === shareId && o.targetPubKeyId === targetPubKeyId)
        );
        await this.saveSettings();
      }
    );
  }

  public getIdentityBackupJson(): string | null {
    if (!this.settings.identity) return null;
    const backup: KeyBackupFile = {
      v: 1,
      displayName: this.settings.displayName || "Peer",
      identity: this.settings.identity,
      exportedAt: Date.now(),
    };
    return JSON.stringify(backup, null, 2);
  }

  public downloadIdentityBackup() {
    const json = this.getIdentityBackupJson();
    if (!json || !this.settings.identity) return;
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `p2p-collab-keys-${this.settings.identity.pubKeyId.slice(0, 8)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    new Notice("Downloaded identity keys backup.");
  }

  public async importIdentityBackup(backup: KeyBackupFile) {
    this.settings.identity = backup.identity;
    if (backup.displayName) this.settings.displayName = backup.displayName;
    await this.saveSettings();

    for (const s of this.sessions.values()) s.destroy();
    this.sessions.clear();
    this.startInbox();
    this.inbox?.start();
    for (const cfg of this.settings.shares) {
      await this.startSession(cfg);
    }
    this.refreshSidebars();
    void this.rebindAllEditors();
    new Notice(`Restored identity keys (${backup.identity.pubKeyId.slice(0, 8)}...)`);
  }

  public openSidebarFromSettings(route: SidebarRoute = { page: "home" }) {
    (this.app as unknown as { setting?: { close?: () => void } }).setting?.close?.();
    void this.openSidebarRoute(route);
  }

  public async openSidebarRoute(route: SidebarRoute) {
    await this.activateSidebar();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_P2P_SHARES)) {
      if (leaf.view instanceof SharesSidebarView) {
        leaf.view.setRoute(route);
      }
    }
  }

  private patchMarkdownViewSwitchSafety() {
    const plugin = this;
    const proto = MarkdownView.prototype as unknown as {
      onUnloadFile: (file: TFile) => Promise<void>;
      setViewData: (data: string, clear: boolean) => void;
    };

    const origUnload = proto.onUnloadFile;
    const origSetViewData = proto.setViewData;

    proto.onUnloadFile = function (this: MarkdownView, file: TFile) {
      plugin.detachView(this);
      return origUnload.call(this, file);
    };

    proto.setViewData = function (this: MarkdownView, data: string, clear: boolean) {
      if (clear) {
        plugin.detachView(this);
      }
      return origSetViewData.call(this, data, clear);
    };

    this.register(() => {
      proto.onUnloadFile = origUnload;
      proto.setViewData = origSetViewData;
    });
  }

  private detachView(view: MarkdownView) {
    const cm = (view.editor as unknown as { cm?: EditorView })?.cm;
    if (!cm) return;
    if (this.boundViews.has(cm)) {
      this.boundViews.delete(cm);
      this.dispatchCollab(cm, []);
    }
    this.updateReadOnlyBanner(view, false);
  }

  public getSessions(): ShareSession[] {
    return Array.from(this.sessions.values());
  }

  public getTransfers(): TransferItem[] {
    return Array.from(this.transfers.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 15);
  }

  public async forceRescanAll() {
    for (const s of this.sessions.values()) {
      await s.forceRescan();
    }
    new Notice("Rescanned & requested missing files.");
  }

  public clearCompletedTransfers() {
    for (const [id, t] of this.transfers.entries()) {
      if (t.status === "done") this.transfers.delete(id);
    }
    this.refreshSidebars();
  }

  public getMyPublicKeyString(): string | null {
    if (!this.settings.identity) return null;
    return encodeKeyBundle({
      v: 1,
      pubKeyId: this.settings.identity.pubKeyId,
      name: this.settings.displayName || "Peer",
      signingPublicJwk: this.settings.identity.signingPublicJwk,
      ecdhPublicJwk: this.settings.identity.ecdhPublicJwk,
    });
  }

  public async updateDisplayName(name: string) {
    this.settings.displayName = name || "Peer";
    await this.saveSettings();
    for (const s of this.sessions.values()) {
      s.updateLocalDisplayName(this.settings.displayName);
    }
    this.refreshSidebars();
  }

  public async saveContact(bundle: UserKeyBundle, customNickname?: string) {
    const existing = this.settings.contacts.find((c) => c.pubKeyId === bundle.pubKeyId);
    const name = customNickname?.trim() || bundle.name || "Peer";
    if (existing) {
      existing.name = name;
      existing.signingPublicJwk = bundle.signingPublicJwk;
      existing.ecdhPublicJwk = bundle.ecdhPublicJwk;
    } else {
      this.settings.contacts.push({
        pubKeyId: bundle.pubKeyId,
        name,
        signingPublicJwk: bundle.signingPublicJwk,
        ecdhPublicJwk: bundle.ecdhPublicJwk,
        addedAt: Date.now(),
      });
    }
    await this.saveSettings();
    this.refreshSidebars();
  }

  public async renameContact(pubKeyId: string, newName: string) {
    const c = this.settings.contacts.find((x) => x.pubKeyId === pubKeyId);
    if (!c) return;
    const clean = newName.trim();
    if (!clean) return;
    c.name = clean;
    await this.saveSettings();
    this.refreshSidebars();
  }

  public async removeContact(pubKeyId: string) {
    this.settings.contacts = this.settings.contacts.filter((c) => c.pubKeyId !== pubKeyId);
    await this.saveSettings();
    this.refreshSidebars();
  }

  public async queueOfferForPeer(session: ShareSession, bundle: UserKeyBundle) {
    this.settings.pendingOffers = this.settings.pendingOffers.filter(
      (o) => !(o.shareId === session.config.shareId && o.targetPubKeyId === bundle.pubKeyId)
    );
    this.settings.pendingOffers.push({
      id: `${session.config.shareId}:${bundle.pubKeyId}`,
      shareId: session.config.shareId,
      targetPubKeyId: bundle.pubKeyId,
      targetEcdhJwk: bundle.ecdhPublicJwk,
      payload: {
        v: 1,
        shareId: session.config.shareId,
        name: session.config.name,
        type: session.config.type,
        ownerPubKeyId: session.config.ownerPubKeyId,
        ownerSigningJwk: session.config.ownerSigningJwk,
        ownerEcdhJwk: session.config.ownerEcdhJwk,
        signalingUrl: session.config.signalingUrl,
      },
    });
    await this.saveSettings();
    this.inbox?.syncOutbox();
  }

  public async cancelOffersForPeer(shareId: string, pubKeyId: string) {
    this.settings.pendingOffers = this.settings.pendingOffers.filter(
      (o) => !(o.shareId === shareId && o.targetPubKeyId === pubKeyId)
    );
    await this.saveSettings();
    this.inbox?.syncOutbox();
  }

  public async createShare(name: string, type: ShareType, localPath: string) {
    if (!this.settings.identity) return;
    const cfg: ShareConfig = {
      shareId: crypto.randomUUID(),
      name,
      type,
      localPath: normalizePath(localPath),
      ownerPubKeyId: this.settings.identity.pubKeyId,
      ownerSigningJwk: this.settings.identity.signingPublicJwk,
      ownerEcdhJwk: this.settings.identity.ecdhPublicJwk,
      signalingUrl: this.settings.signalingUrl,
      enabled: true,
    };
    this.settings.shares.push(cfg);
    await this.saveSettings();
    await this.startSession(cfg);
    await this.openSidebarRoute({ page: "manage", shareId: cfg.shareId, tab: "members" });
    new Notice(`Created P2P share "${name}"`);
  }

  public async acceptIncomingShare(shareId: string, localPath: string) {
    const incoming = this.settings.incomingShares.find((x) => x.payload.shareId === shareId);
    if (!incoming) return;
    this.settings.incomingShares = this.settings.incomingShares.filter(
      (x) => x.payload.shareId !== shareId
    );
    if (!this.sessions.has(shareId)) {
      const p = incoming.payload;
      const cfg: ShareConfig = {
        shareId: p.shareId,
        name: p.name,
        type: p.type,
        localPath: normalizePath(localPath),
        ownerPubKeyId: p.ownerPubKeyId,
        ownerSigningJwk: p.ownerSigningJwk,
        ownerEcdhJwk: p.ownerEcdhJwk,
        signalingUrl: p.signalingUrl || this.settings.signalingUrl,
        enabled: true,
      };
      this.settings.shares.push(cfg);
      await this.saveSettings();
      await this.startSession(cfg);
      new Notice(`Accepted "${p.name}"`);
    } else {
      await this.saveSettings();
    }
    this.refreshSidebars();
  }

  public async declineIncomingShare(shareId: string) {
    this.settings.incomingShares = this.settings.incomingShares.filter(
      (x) => x.payload.shareId !== shareId
    );
    await this.saveSettings();
    this.refreshSidebars();
  }

  public async removeShare(shareId: string) {
    const session = this.sessions.get(shareId);
    session?.destroy();
    this.sessions.delete(shareId);
    this.settings.shares = this.settings.shares.filter((s) => s.shareId !== shareId);
    this.settings.pendingOffers = this.settings.pendingOffers.filter((o) => o.shareId !== shareId);
    await this.saveSettings();
    this.inbox?.syncOutbox();
    this.refreshSidebars();
    void this.rebindAllEditors();
  }

  private refreshReadingViewsForPath(vaultPath: string, text: string) {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === vaultPath && view.getMode() === "preview") {
        view.setViewData(text, false);
      }
    }
  }

  private isLiveMarkdownEditorOpen(vaultPath: string): boolean {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === vaultPath) {
        const cm = (view.editor as unknown as { cm?: EditorView })?.cm;
        const bound = cm ? this.boundViews.get(cm) : undefined;
        // Only skip disk flushes when an editor is actively in Editing mode with Write access
        if (bound && bound.canWrite && view.getMode() === "source") {
          return true;
        }
      }
    }
    return false;
  }

  private isPathInsideAnyShare(vaultPath: string): boolean {
    for (const s of this.sessions.values()) {
      const clean = normalizePath(vaultPath);
      const root = normalizePath(s.config.localPath);
      if (clean === root || s.resolveRelPath(vaultPath) !== null) return true;
    }
    return false;
  }

  private async makeEditableCopy(sourceFile: TFile) {
    const content = await this.app.vault.read(sourceFile);
    const useSubfolder = this.isPathInsideAnyShare(`${sourceFile.basename} (Copy).md`);
    const prefix = useSubfolder ? "Local Copies/" : "";
    if (useSubfolder && !this.app.vault.getAbstractFileByPath("Local Copies")) {
      await this.app.vault.createFolder("Local Copies").catch(() => {});
    }

    let n = 1;
    let destPath = normalizePath(`${prefix}${sourceFile.basename} (Copy).md`);
    while (this.app.vault.getAbstractFileByPath(destPath)) {
      n++;
      destPath = normalizePath(`${prefix}${sourceFile.basename} (Copy ${n}).md`);
    }

    const created = await this.app.vault.create(destPath, content);
    await this.app.workspace.getLeaf("tab").openFile(created);
    new Notice(`Created editable copy: ${destPath}`);
  }

  private async startSession(cfg: ShareConfig) {
    if (!this.settings.identity || this.sessions.has(cfg.shareId)) return;
    const session = new ShareSession(
      this.app,
      cfg,
      this.settings.identity,
      () => this.settings.displayName || "Peer",
      () => this.saveSettings(),
      () => {
        this.refreshSidebars();
        void this.rebindAllEditors();
      },
      (item) => {
        this.transfers.set(item.id, item);
        this.scheduleSidebarRefresh();
      },
      (vaultPath) => this.isLiveMarkdownEditorOpen(vaultPath),
      (vaultPath, text) => this.refreshReadingViewsForPath(vaultPath, text),
      () => this.getSignalingConfig()
    );
    this.sessions.set(cfg.shareId, session);
    await session.start();
  }

  private dispatchCollab(cm: EditorView, ext: Extension) {
    if (this.collabCompartment.get(cm.state) === undefined) {
      cm.dispatch({ effects: StateEffect.appendConfig.of(this.collabCompartment.of(ext)) });
    } else {
      cm.dispatch({ effects: this.collabCompartment.reconfigure(ext) });
    }
  }

  private updateReadOnlyBanner(view: MarkdownView, showReadOnly: boolean, file?: TFile) {
    const existing = view.containerEl.querySelector(".p2p-readonly-banner");
    if (!showReadOnly) {
      existing?.remove();
      return;
    }
    if (existing) return;
    const content = view.containerEl.querySelector(".view-content");
    if (!content) return;

    const banner = document.createElement("div");
    banner.className = "p2p-readonly-banner";

    const msg = document.createElement("span");
    msg.textContent = "Read-Only Share — edits disabled. Make a copy to edit.";
    banner.appendChild(msg);

    if (file) {
      const btn = document.createElement("button");
      btn.className = "p2p-btn-subtle p2p-copy-btn";
      btn.textContent = "Make a Copy";
      btn.onclick = () => void this.makeEditableCopy(file);
      banner.appendChild(btn);
    }

    content.prepend(banner);
  }

  private async forceReadingView(leaf: WorkspaceLeaf) {
    if (this.forcingPreview.has(leaf)) return;
    this.forcingPreview.add(leaf);
    try {
      const viewState = leaf.getViewState();
      if (viewState.state?.mode !== "preview") {
        const now = Date.now();
        if (now - this.lastReadOnlyNotice > 1800) {
          this.lastReadOnlyNotice = now;
          new Notice("Read-Only Share: make a copy to edit.");
        }
        await leaf.setViewState({
          ...viewState,
          state: { ...(viewState.state || {}), mode: "preview" },
        });
      }
    } finally {
      this.forcingPreview.delete(leaf);
    }
  }

  private async rebindAllEditors() {
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    let activeStatus = `P2P: ${this.sessions.size} share(s)`;

    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.file) continue;

      const cm = (view.editor as unknown as { cm?: EditorView })?.cm;
      if (!cm) continue;

      let matched = false;
      for (const session of this.sessions.values()) {
        const binding = await session.getBindingForVaultPath(view.file.path);
        if (!binding) continue;

        matched = true;
        const boundFilePath = view.file.path;
        const key = `${session.config.shareId}:${boundFilePath}:${binding.canWrite}:${binding.permLabel}`;
        const prev = this.boundViews.get(cm);

        if (prev?.key !== key) {
          if (prev) {
            this.boundViews.delete(cm);
            this.dispatchCollab(cm, []);
          }

          if (!binding.canWrite) {
            // Strictly lock CM6 read-only (no yCollab writing)
            const readOnlyExt: Extension = [
              EditorState.readOnly.of(true),
              EditorView.editable.of(false),
            ];
            this.boundViews.set(cm, { key, filePath: boundFilePath, canWrite: false });
            this.dispatchCollab(cm, readOnlyExt);
          } else {
            const yStr = binding.ytext.toString();
            if (cm.state.doc.toString() !== yStr) {
              view.editor.setValue(yStr);
            }

            const guardFilter = EditorState.transactionFilter.of((tr) => {
              if (tr.docChanged && view.file?.path !== boundFilePath) {
                this.boundViews.delete(cm);
                return [tr, { effects: this.collabCompartment.reconfigure([]) }];
              }
              return tr;
            });

            const undoManager = new Y.UndoManager(binding.ytext);
            const ext: Extension = [
              guardFilter,
              yCollab(binding.ytext, binding.awareness, { undoManager }),
              liveMouseExtension(binding.mouseChannel),
            ];
            this.boundViews.set(cm, { key, filePath: boundFilePath, canWrite: true });
            this.dispatchCollab(cm, ext);
          }
        }

        if (!binding.canWrite && view.getMode() !== "preview") {
          void this.forceReadingView(leaf);
        }

        this.updateReadOnlyBanner(view, !binding.canWrite, view.file);

        if (view === activeView) {
          if (!binding.canWrite) {
            activeStatus = `P2P: Read-Only (${session.getPeerCount()} live)`;
          } else {
            activeStatus = `P2P: ${binding.permLabel} · live cursors on (${session.getPeerCount()} live)`;
          }
        }
        break;
      }

      if (!matched) {
        if (this.boundViews.has(cm)) {
          this.boundViews.delete(cm);
          this.dispatchCollab(cm, []);
        }
        this.updateReadOnlyBanner(view, false);
      }
    }

    this.statusEl?.setText(activeStatus);
  }

  private async activateSidebar() {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_P2P_SHARES);
    if (existing.length > 0) {
      this.app.workspace.revealLeaf(existing[0]);
      return;
    }
    const leaf = Platform.isMobile
      ? this.app.workspace.getLeftLeaf(false)
      : this.app.workspace.getRightLeaf(false);
    if (leaf) {
      await leaf.setViewState({ type: VIEW_TYPE_P2P_SHARES, active: true });
      this.app.workspace.revealLeaf(leaf);
    }
  }

  private scheduleSidebarRefresh() {
    if (this.renderTimer !== null) return;
    this.renderTimer = window.setTimeout(() => {
      this.renderTimer = null;
      this.refreshSidebars();
    }, 90);
  }

  private refreshSidebars() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_P2P_SHARES)) {
      if (leaf.view instanceof SharesSidebarView) {
        leaf.view.refreshIfNotTyping();
      }
    }
  }

  async loadSettings() {
    const data = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    if (!Array.isArray(this.settings.contacts)) this.settings.contacts = [];
    if (!Array.isArray(this.settings.shares)) this.settings.shares = [];
    if (!Array.isArray(this.settings.pendingOffers)) this.settings.pendingOffers = [];
    if (!Array.isArray(this.settings.incomingShares)) this.settings.incomingShares = [];
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}
