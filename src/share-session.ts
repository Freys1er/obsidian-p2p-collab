import { App, Notice, TFile, TFolder, normalizePath } from "obsidian";
import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import * as awarenessProtocol from "y-protocols/awareness";
import {
  base64ToUint8,
  decryptBytes,
  encodeShareLink,
  encryptBytes,
  generateRawCek,
  sha256Hex,
  signText,
  uint8ToBase64,
  unwrapCekFromPeer,
  verifyText,
  wrapCekForPeer,
} from "./crypto";
import {
  MANIFEST_SCOPE,
  PermissionLedger,
  normalizeScopePath,
  signLedgerOp,
} from "./ledger";
import type { MouseChannel, MouseState, RemoteMousePayload } from "./mouse-cursor";
import type {
  ExplicitPathRule,
  LedgerOp,
  PathPerm,
  ShareConfig,
  SignalingConfig,
  StoredIdentity,
  TransferItem,
  UserKeyBundle,
} from "./types";
import { RoomWireMessage, WebRTCRoom } from "./webrtc-room";

interface FileMeta {
  kind?: "crdt" | "blob";
  docId: string;
  size?: number;
  sha256?: string;
  deleted: boolean;
  updatedAt: number;
}

const COLORS = ["#30bced", "#6eeb83", "#ffbc42", "#ee6352", "#c77dff", "#1be7ff"];
const META_DOC_ID = "__manifest__";
const CHUNK_CHARS = 16384;
const BLOB_CHUNK_BYTES = 16384;

function isCrdtExtension(ext: string): boolean {
  const e = ext.toLowerCase();
  return e === "md" || e === "canvas" || e === "base";
}

function fileNameFromRel(relPath: string, fallback: string): string {
  if (relPath === ".") return fallback;
  const parts = relPath.split("/");
  return parts[parts.length - 1] || fallback;
}

function applyMinimalDiffToYText(ytext: Y.Text, newText: string) {
  const oldText = ytext.toString();
  if (oldText === newText) return;

  let start = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (start < minLen && oldText.charCodeAt(start) === newText.charCodeAt(start)) {
    start++;
  }

  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldText.charCodeAt(oldEnd - 1) === newText.charCodeAt(newEnd - 1)
  ) {
    oldEnd--;
    newEnd--;
  }

  if (oldEnd > start) {
    ytext.delete(start, oldEnd - start);
  }
  if (newEnd > start) {
    ytext.insert(start, newText.slice(start, newEnd));
  }
}

export class ShareSession {
  public readonly ledger: PermissionLedger;
  private ledgerDoc = new Y.Doc();
  private ledgerPersist: IndexeddbPersistence;
  private ledgerArray: Y.Array<string>;

  private metaDoc = new Y.Doc();
  private metaPersist: IndexeddbPersistence;
  private filesMap: Y.Map<FileMeta>;

  private noteDocs = new Map<
    string,
    {
      doc: Y.Doc;
      persist: IndexeddbPersistence;
      awareness: awarenessProtocol.Awareness;
    }
  >();

  private incomingDocChunks = new Map<
    string,
    { chunks: string[]; received: number; totalChunks: number; rawBytes: number }
  >();
  private incomingBlobChunks = new Map<
    string,
    { chunks: Uint8Array[]; received: number; totalChunks: number; totalBytes: number; receivedBytes: number }
  >();
  private pendingSyncReq = new Set<string>();
  private pendingBlobReq = new Set<string>();
  private blobQueue: Array<{ relPath: string; sha256: string; peerId?: string }> = [];
  private activeBlobDownloads = 0;
  private blobReqSentAt = new Map<string, number>();
  private blobWatchdog: number | null = null;
  private lastManifestBump = new Map<string, number>();
  private seenDocSigs = new Set<string>();
  private seenDocSigOrder: string[] = [];
  private activeCrdtSends = 0;
  private lastSyncedBlobSize = new Map<string, number>();
  private reconciling = false;
  private reconcileQueued = false;
  private lastSyncedBlobSha = new Map<string, string>();
  private mouseListeners = new Map<string, Set<(p: RemoteMousePayload) => void>>();

  private room: WebRTCRoom | null = null;
  private scopeKeys = new Map<string, { epoch: number; keyRaw: Uint8Array }>();
  private writingPaths = new Set<string>();
  private diskFlushTimers = new Map<string, number>();
  private started = false;
  private destroyed = false;
  private peerCount = 0;
  private myColor = COLORS[Math.floor(Math.random() * COLORS.length)];

  constructor(
    private app: App,
    public readonly config: ShareConfig,
    private identity: StoredIdentity,
    private getDisplayName: () => string,
    private onSaveConfig: () => Promise<void>,
    private onUiUpdate: () => void,
    private onTransferUpdate: (item: TransferItem) => void,
    private onActiveEditorCheck: (vaultPath: string) => boolean,
    private onRemoteTextUpdated?: (vaultPath: string, text: string) => void,
    private getSignalConfig?: () => SignalingConfig
  ) {
    this.ledger = new PermissionLedger(config.ownerPubKeyId, config.ownerSigningJwk);
    this.ledgerPersist = new IndexeddbPersistence(`p2p-ledger-${config.shareId}`, this.ledgerDoc);
    this.ledgerArray = this.ledgerDoc.getArray<string>("ops");

    this.metaPersist = new IndexeddbPersistence(`p2p-meta-${config.shareId}`, this.metaDoc);
    this.filesMap = this.metaDoc.getMap<FileMeta>("files");
  }

  public reconnect() {
    this.room?.forceReconnect();
  }

    public getDiagnostics(): string {
    return this.room?.getDiagnostics() ?? "no room";
  }

  public getSignalStatusLabel(): string {
    return this.room?.getSignalStatusLabel() ?? "WS offline";
  }

  public getPeerCount(): number {
    return this.peerCount;
  }

  public isOwner(): boolean {
    return this.config.ownerPubKeyId === this.identity.pubKeyId;
  }

  public getAllShareRelPaths(): string[] {
    const out = new Set<string>(["."]);
    for (const [relPath, meta] of this.getSortedManifestEntries()) {
      if (meta.deleted) continue;
      out.add(relPath);
      const parts = relPath.split("/");
      for (let i = 1; i < parts.length; i++) {
        out.add(parts.slice(0, i).join("/"));
      }
    }
    return Array.from(out).sort((a, b) => a.localeCompare(b));
  }

  public getShareCode(): string {
    return encodeShareLink({
      v: 1,
      shareId: this.config.shareId,
      name: this.config.name,
      type: this.config.type,
      ownerPubKeyId: this.config.ownerPubKeyId,
      ownerSigningJwk: this.config.ownerSigningJwk,
      ownerEcdhJwk: this.config.ownerEcdhJwk,
      signalingUrl: this.config.signalingUrl,
    });
  }

  public updateLocalDisplayName(name: string) {
    for (const entry of this.noteDocs.values()) {
      entry.awareness.setLocalStateField("user", {
        name: name || "Peer",
        color: this.myColor,
        colorLight: `${this.myColor}33`,
      });
    }
  }

  public async start() {
    if (this.started || this.destroyed) return;
    this.started = true;

    await Promise.all([this.ledgerPersist.whenSynced, this.metaPersist.whenSynced]);
    if (this.destroyed) return;

    const existingOps: LedgerOp[] = [];
    for (const raw of this.ledgerArray.toArray()) {
      try {
        existingOps.push(JSON.parse(raw));
      } catch {}
    }
    await this.ledger.mergeOps(existingOps);

    if (this.isOwner() && this.ledger.getOps().length === 0) {
      const initOp = await signLedgerOp(this.identity.signingPrivateJwk, {
        opId: crypto.randomUUID(),
        seq: 1,
        op: "init",
        pubKeyId: this.identity.pubKeyId,
        signingJwk: this.identity.signingPublicJwk,
        ecdhJwk: this.identity.ecdhPublicJwk,
        name: this.getDisplayName(),
        ts: Date.now(),
      });
      await this.appendLedgerOp(initOp);
    }

    if (this.config.ownerScopeKeys) {
      for (const [scope, entry] of Object.entries(this.config.ownerScopeKeys)) {
        this.scopeKeys.set(scope, { epoch: entry.epoch, keyRaw: base64ToUint8(entry.keyB64) });
      }
    }

    await this.unwrapMyScopeKeys();

    if (this.isOwner()) {
      if (!this.scopeKeys.has(MANIFEST_SCOPE)) {
        await this.ensureOwnerScopeKey(MANIFEST_SCOPE);
      }
      if (!this.scopeKeys.has(".")) {
        await this.ensureOwnerScopeKey(".");
      }
    }

    for (const [relPath, meta] of this.filesMap.entries()) {
      if (
        !meta.deleted &&
        (meta.kind ?? "crdt") === "crdt" &&
        this.ledger.getEffectivePathPermission(this.identity.pubKeyId, relPath) !== "none"
      ) {
        await this.ensureNoteDoc(meta.docId, relPath, true);
      }
    }

    this.filesMap.observe(() => {
      void this.reconcileManifestToDisk();
    });

    this.metaDoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "remote") return;
      void this.sendDocUpdateOrChunks(META_DOC_ID, "Manifest", MANIFEST_SCOPE, update);
    });

    if (this.config.enabled) {
      this.connectRoom();
    }
    this.blobWatchdog = window.setInterval(() => this.sweepStalledBlobs(), 4000);

    if (this.ledger.hasAnyWritePermission(this.identity.pubKeyId)) {
      try {
        await this.scanLocalDiskOnStartup();
      } catch (err) {
        console.error("P2P startup scan error:", err);
      }
    }
    this.onUiUpdate();
  }

  private async ensureOwnerScopeKey(scopePath: string): Promise<Uint8Array> {
    const existing = this.scopeKeys.get(scopePath);
    if (existing) return existing.keyRaw;
    const keyRaw = await generateRawCek();
    const epoch = 1;
    this.scopeKeys.set(scopePath, { epoch, keyRaw });
    if (this.isOwner()) {
      this.config.ownerScopeKeys = this.config.ownerScopeKeys || {};
      this.config.ownerScopeKeys[scopePath] = { epoch, keyB64: uint8ToBase64(keyRaw) };
      await this.onSaveConfig();
    }
    return keyRaw;
  }

  private connectRoom() {
    if (this.room || this.destroyed) return;
    this.room = new WebRTCRoom(
      () => this.getSignalConfig ? this.getSignalConfig() : { mode: "cloudflare", cfUrl: this.config.signalingUrl, nostrRelays: [] },
      this.config.shareId,
      this.identity,
      {
        onPeerOpen: (remotePeerId) => {
          this.room?.sendTo(remotePeerId, {
            kind: "peer_intro",
            pubKeyId: this.identity.pubKeyId,
            name: this.getDisplayName(),
          });
          const allOps = this.ledger.getOps();
          for (let i = 0; i < allOps.length; i += 10) {
            this.room?.sendTo(remotePeerId, {
              kind: "ledger_ops",
              ops: allOps.slice(i, i + 10),
            });
          }
          this.requestAllDocSyncs(remotePeerId);
          this.broadcastAllAwareness(remotePeerId);
          void this.reconcileManifestToDisk(remotePeerId);
        },
        onMessage: (remotePeerId, msg) => {
          void this.handleWireMessage(remotePeerId, msg);
        },
        onPeersChanged: (count) => {
          const wasZero = this.peerCount === 0;
          this.peerCount = count;
          if (wasZero && count > 0) {
            this.blobReqSentAt.clear();
            this.pendingBlobReq.clear();
            this.activeBlobDownloads = 0;
            this.pumpBlobQueue();
          }
          this.onUiUpdate();
        },
      }
    );
  }

  private async unwrapMyScopeKeys(): Promise<boolean> {
    let unlockedNew = false;
    const wrappedMap = this.ledger.getWrappedScopeKeysFor(this.identity.pubKeyId);

    for (const [scopePath, wrapped] of wrappedMap.entries()) {
      if (scopePath !== MANIFEST_SCOPE) {
        const perm = this.ledger.getEffectivePathPermission(this.identity.pubKeyId, scopePath);
        if (perm === "none") {
          this.scopeKeys.delete(scopePath);
          continue;
        }
      } else if (!this.ledger.isActiveMember(this.identity.pubKeyId)) {
        this.scopeKeys.delete(MANIFEST_SCOPE);
        continue;
      }

      const current = this.scopeKeys.get(scopePath);
      if (!current || wrapped.epoch > current.epoch) {
        try {
          const keyRaw = await unwrapCekFromPeer(this.identity.ecdhPrivateJwk, wrapped.wrappedKey);
          this.scopeKeys.set(scopePath, { epoch: wrapped.epoch, keyRaw });
          if (this.isOwner()) {
            this.config.ownerScopeKeys = this.config.ownerScopeKeys || {};
            this.config.ownerScopeKeys[scopePath] = {
              epoch: wrapped.epoch,
              keyB64: uint8ToBase64(keyRaw),
            };
            await this.onSaveConfig();
          }
          unlockedNew = true;
        } catch {}
      }
    }
    return unlockedNew;
  }

    private broadcastLedgerOps(ops: LedgerOp[], targetPeerId?: string) {
    if (!this.room || ops.length === 0) return;
    for (let i = 0; i < ops.length; i += 10) {
      const msg: RoomWireMessage = { kind: "ledger_ops", ops: ops.slice(i, i + 10) };
      if (targetPeerId) {
        this.room.sendTo(targetPeerId, msg);
      } else {
        this.room.broadcast(msg);
      }
    }
  }

  private async appendLedgerOp(op: LedgerOp) {
    const accepted = await this.ledger.mergeOps([op]);
    if (accepted.length > 0) {
      this.ledgerArray.push(accepted.map((o) => JSON.stringify(o)));
    }
  }

  /** Adds a user under you with NO folder/file permissions yet */
  public async addMemberByKey(bundle: UserKeyBundle, customName?: string) {
    if (!this.ledger.isActiveMember(this.identity.pubKeyId)) {
      throw new Error("You are not an active member of this share.");
    }
    if (bundle.pubKeyId === this.identity.pubKeyId) {
      throw new Error("You are already a member.");
    }
    const manifestKey = this.scopeKeys.get(MANIFEST_SCOPE)?.keyRaw;
    if (!manifestKey) {
      throw new Error("Share manifest key not available yet.");
    }

    const addOp = await signLedgerOp(this.identity.signingPrivateJwk, {
      opId: crypto.randomUUID(),
      seq: this.ledger.getNextSeq(),
      op: "add_member",
      targetPubKeyId: bundle.pubKeyId,
      targetSigningJwk: bundle.signingPublicJwk,
      targetEcdhJwk: bundle.ecdhPublicJwk,
      targetName: customName?.trim() || bundle.name || "Peer",
      parentPubKeyId: this.identity.pubKeyId,
      ts: Date.now(),
      actorPubKeyId: this.identity.pubKeyId,
    });

    const wrappedManifest = await wrapCekForPeer(
      this.identity.ecdhPrivateJwk,
      this.identity.ecdhPublicJwk,
      bundle.ecdhPublicJwk,
      manifestKey
    );
    const wrapOp = await signLedgerOp(this.identity.signingPrivateJwk, {
      opId: crypto.randomUUID(),
      seq: this.ledger.getNextSeq() + 1,
      op: "wrap_scope_key",
      targetPubKeyId: bundle.pubKeyId,
      scopePath: MANIFEST_SCOPE,
      epoch: this.ledger.getScopeEpoch(MANIFEST_SCOPE),
      wrappedKey: wrappedManifest,
      ts: Date.now(),
      actorPubKeyId: this.identity.pubKeyId,
    });

    await this.appendLedgerOp(addOp);
    await this.appendLedgerOp(wrapOp);
    this.room?.broadcast({ kind: "ledger_ops", ops: [addOp, wrapOp] });
    this.onUiUpdate();
  }

  public async setPathPermission(
    targetPubKeyId: string,
    rawScopePath: string,
    rule: ExplicitPathRule
  ) {
    if (!this.ledger.canManage(this.identity.pubKeyId, targetPubKeyId)) {
      throw new Error("You cannot manage this member.");
    }
    const scopePath = normalizeScopePath(rawScopePath);
    const myPerm = this.ledger.getEffectivePathPermission(this.identity.pubKeyId, scopePath);
    if (rule === "write" && myPerm !== "write") {
      throw new Error("You need Write access on this path to grant Write.");
    }
    if (rule === "read" && myPerm === "none") {
      throw new Error("You do not have access to this path.");
    }

    const subtreeIds = [
      targetPubKeyId,
      ...this.ledger
        .getMembers()
        .filter((m) => this.ledger.isDescendant(targetPubKeyId, m.pubKeyId))
        .map((m) => m.pubKeyId),
    ];

    const hadScopeAccess = new Map<string, Set<string>>();
    const allScopes = new Set<string>([scopePath, ...this.ledger.getDefinedScopes()]);
    for (const s of allScopes) {
      const set = new Set<string>();
      for (const id of subtreeIds) {
        if (this.ledger.getEffectivePathPermission(id, s) !== "none") {
          set.add(id);
        }
      }
      hadScopeAccess.set(s, set);
    }

    const permOp = await signLedgerOp(this.identity.signingPrivateJwk, {
      opId: crypto.randomUUID(),
      seq: this.ledger.getNextSeq(),
      op: "set_path_perm",
      targetPubKeyId,
      scopePath,
      rule,
      ts: Date.now(),
      actorPubKeyId: this.identity.pubKeyId,
    });
    await this.appendLedgerOp(permOp);

    const opsToSend: LedgerOp[] = [permOp];

    // Update UI & send the permission op immediately if no key rotation is needed
    let needsOwnerSave = false;

    for (const s of allScopes) {
      const prevSet = hadScopeAccess.get(s) ?? new Set<string>();
      let anyoneLost = false;
      for (const id of prevSet) {
        if (this.ledger.getEffectivePathPermission(id, s) === "none") {
          anyoneLost = true;
          break;
        }
      }

      if (anyoneLost) {
        if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, s) === "none") {
          continue;
        }
        const nextEpoch = this.ledger.getScopeEpoch(s) + 1;
        const freshKey = await generateRawCek();
        this.scopeKeys.set(s, { epoch: nextEpoch, keyRaw: freshKey });
        if (this.isOwner()) {
          this.config.ownerScopeKeys = this.config.ownerScopeKeys || {};
          this.config.ownerScopeKeys[s] = { epoch: nextEpoch, keyB64: uint8ToBase64(freshKey) };
          needsOwnerSave = true;
        }
        for (const m of this.ledger.getMembers()) {
          if (m.pubKeyId === this.identity.pubKeyId) continue;
          if (this.ledger.getEffectivePathPermission(m.pubKeyId, s) === "none") continue;
          const wrappedKey = await wrapCekForPeer(
            this.identity.ecdhPrivateJwk,
            this.identity.ecdhPublicJwk,
            m.ecdhJwk,
            freshKey
          );
          const wrapOp = await signLedgerOp(this.identity.signingPrivateJwk, {
            opId: crypto.randomUUID(),
            seq: this.ledger.getNextSeq(),
            op: "wrap_scope_key",
            targetPubKeyId: m.pubKeyId,
            scopePath: s,
            epoch: nextEpoch,
            wrappedKey,
            ts: Date.now(),
            actorPubKeyId: this.identity.pubKeyId,
          });
          await this.appendLedgerOp(wrapOp);
          opsToSend.push(wrapOp);
        }
        continue;
      }

      // If s is the newly granted scopePath and does not have a key yet, create one once
      let scopeKey = this.scopeKeys.get(s)?.keyRaw;
      const targetNowHas = this.ledger.getEffectivePathPermission(targetPubKeyId, s) !== "none";
      if (!scopeKey && s === scopePath && targetNowHas) {
        const epoch = this.ledger.getScopeEpoch(s);
        scopeKey = await generateRawCek();
        this.scopeKeys.set(s, { epoch, keyRaw: scopeKey });
        if (this.isOwner()) {
          this.config.ownerScopeKeys = this.config.ownerScopeKeys || {};
          this.config.ownerScopeKeys[s] = { epoch, keyB64: uint8ToBase64(scopeKey) };
          needsOwnerSave = true;
        }
        for (const m of this.ledger.getMembers()) {
          if (m.pubKeyId === this.identity.pubKeyId) continue;
          if (this.ledger.getEffectivePathPermission(m.pubKeyId, s) === "none") continue;
          const wrappedKey = await wrapCekForPeer(
            this.identity.ecdhPrivateJwk,
            this.identity.ecdhPublicJwk,
            m.ecdhJwk,
            scopeKey
          );
          const wrapOp = await signLedgerOp(this.identity.signingPrivateJwk, {
            opId: crypto.randomUUID(),
            seq: this.ledger.getNextSeq(),
            op: "wrap_scope_key",
            targetPubKeyId: m.pubKeyId,
            scopePath: s,
            epoch,
            wrappedKey,
            ts: Date.now(),
            actorPubKeyId: this.identity.pubKeyId,
          });
          await this.appendLedgerOp(wrapOp);
          opsToSend.push(wrapOp);
        }
        continue;
      }

      // Otherwise only wrap existing key for subtree members who newly gained access to s
      if (scopeKey) {
        for (const id of subtreeIds) {
          if (prevSet.has(id)) continue;
          if (this.ledger.getEffectivePathPermission(id, s) === "none") continue;
          const m = this.ledger.getMember(id);
          if (!m) continue;
          const wrappedKey = await wrapCekForPeer(
            this.identity.ecdhPrivateJwk,
            this.identity.ecdhPublicJwk,
            m.ecdhJwk,
            scopeKey
          );
          const wrapOp = await signLedgerOp(this.identity.signingPrivateJwk, {
            opId: crypto.randomUUID(),
            seq: this.ledger.getNextSeq(),
            op: "wrap_scope_key",
            targetPubKeyId: id,
            scopePath: s,
            epoch: this.ledger.getScopeEpoch(s),
            wrappedKey,
            ts: Date.now(),
            actorPubKeyId: this.identity.pubKeyId,
          });
          await this.appendLedgerOp(wrapOp);
          opsToSend.push(wrapOp);
        }
      }
    }

    this.broadcastLedgerOps(opsToSend);
    this.onUiUpdate();
    if (needsOwnerSave) void this.onSaveConfig();
  }

  public async reassignMemberManager(targetPubKeyId: string, newParentPubKeyId: string) {
    if (!this.ledger.canManage(this.identity.pubKeyId, targetPubKeyId)) {
      throw new Error("You cannot manage this member.");
    }
    const valid = this.ledger
      .getValidManagerCandidates(this.identity.pubKeyId, targetPubKeyId)
      .some((m) => m.pubKeyId === newParentPubKeyId);
    if (!valid) {
      throw new Error("Invalid manager selection.");
    }

    const subtreeIds = [
      targetPubKeyId,
      ...this.ledger
        .getMembers()
        .filter((m) => this.ledger.isDescendant(targetPubKeyId, m.pubKeyId))
        .map((m) => m.pubKeyId),
    ];

    const hadAccessBefore = new Map<string, Set<string>>();
    for (const scopePath of this.scopeKeys.keys()) {
      if (scopePath === MANIFEST_SCOPE) continue;
      const set = new Set<string>();
      for (const id of subtreeIds) {
        if (this.ledger.getEffectivePathPermission(id, scopePath) !== "none") {
          set.add(id);
        }
      }
      hadAccessBefore.set(scopePath, set);
    }

    const op = await signLedgerOp(this.identity.signingPrivateJwk, {
      opId: crypto.randomUUID(),
      seq: this.ledger.getNextSeq(),
      op: "reassign_manager",
      targetPubKeyId,
      newParentPubKeyId,
      ts: Date.now(),
      actorPubKeyId: this.identity.pubKeyId,
    });
    await this.appendLedgerOp(op);

    const opsToSend: LedgerOp[] = [op];

    for (const [scopePath, prevSet] of hadAccessBefore.entries()) {
      let lostAccess = false;
      for (const id of prevSet) {
        if (this.ledger.getEffectivePathPermission(id, scopePath) === "none") {
          lostAccess = true;
          break;
        }
      }

      if (lostAccess) {
        if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, scopePath) === "none") {
          continue;
        }
        const nextEpoch = this.ledger.getScopeEpoch(scopePath) + 1;
        const freshKey = await generateRawCek();
        this.scopeKeys.set(scopePath, { epoch: nextEpoch, keyRaw: freshKey });
        if (this.isOwner()) {
          this.config.ownerScopeKeys = this.config.ownerScopeKeys || {};
          this.config.ownerScopeKeys[scopePath] = {
            epoch: nextEpoch,
            keyB64: uint8ToBase64(freshKey),
          };
        }
        for (const m of this.ledger.getMembers()) {
          if (m.pubKeyId === this.identity.pubKeyId) continue;
          if (this.ledger.getEffectivePathPermission(m.pubKeyId, scopePath) === "none") continue;
          const wrappedKey = await wrapCekForPeer(
            this.identity.ecdhPrivateJwk,
            this.identity.ecdhPublicJwk,
            m.ecdhJwk,
            freshKey
          );
          const wrapOp = await signLedgerOp(this.identity.signingPrivateJwk, {
            opId: crypto.randomUUID(),
            seq: this.ledger.getNextSeq(),
            op: "wrap_scope_key",
            targetPubKeyId: m.pubKeyId,
            scopePath,
            epoch: nextEpoch,
            wrappedKey,
            ts: Date.now(),
            actorPubKeyId: this.identity.pubKeyId,
          });
          await this.appendLedgerOp(wrapOp);
          opsToSend.push(wrapOp);
        }
      } else {
        const keyRaw = this.scopeKeys.get(scopePath)?.keyRaw;
        if (!keyRaw) continue;
        for (const id of subtreeIds) {
          if (prevSet.has(id)) continue;
          if (this.ledger.getEffectivePathPermission(id, scopePath) === "none") continue;
          const m = this.ledger.getMember(id);
          if (!m) continue;
          const wrappedKey = await wrapCekForPeer(
            this.identity.ecdhPrivateJwk,
            this.identity.ecdhPublicJwk,
            m.ecdhJwk,
            keyRaw
          );
          const wrapOp = await signLedgerOp(this.identity.signingPrivateJwk, {
            opId: crypto.randomUUID(),
            seq: this.ledger.getNextSeq(),
            op: "wrap_scope_key",
            targetPubKeyId: id,
            scopePath,
            epoch: this.ledger.getScopeEpoch(scopePath),
            wrappedKey,
            ts: Date.now(),
            actorPubKeyId: this.identity.pubKeyId,
          });
          await this.appendLedgerOp(wrapOp);
          opsToSend.push(wrapOp);
        }
      }
    }

    if (this.isOwner()) await this.onSaveConfig();
    this.broadcastLedgerOps(opsToSend);
    this.onUiUpdate();
  }

  public async revokeMember(targetPubKeyId: string) {
    if (!this.ledger.canManage(this.identity.pubKeyId, targetPubKeyId)) return;

    const revokeOp = await signLedgerOp(this.identity.signingPrivateJwk, {
      opId: crypto.randomUUID(),
      seq: this.ledger.getNextSeq(),
      op: "revoke",
      targetPubKeyId,
      ts: Date.now(),
      actorPubKeyId: this.identity.pubKeyId,
    });
    await this.appendLedgerOp(revokeOp);

    const opsToSend: LedgerOp[] = [revokeOp];
    const scopesToRotate = Array.from(this.scopeKeys.keys());

    for (const scopePath of scopesToRotate) {
      if (scopePath !== MANIFEST_SCOPE && this.ledger.getEffectivePathPermission(this.identity.pubKeyId, scopePath) === "none") {
        continue;
      }
      const nextEpoch = this.ledger.getScopeEpoch(scopePath) + 1;
      const freshKey = await generateRawCek();
      this.scopeKeys.set(scopePath, { epoch: nextEpoch, keyRaw: freshKey });
      if (this.isOwner()) {
        this.config.ownerScopeKeys = this.config.ownerScopeKeys || {};
        this.config.ownerScopeKeys[scopePath] = {
          epoch: nextEpoch,
          keyB64: uint8ToBase64(freshKey),
        };
      }

      for (const m of this.ledger.getMembers()) {
        if (m.pubKeyId === this.identity.pubKeyId) continue;
        const allowed =
          scopePath === MANIFEST_SCOPE
            ? this.ledger.isActiveMember(m.pubKeyId)
            : this.ledger.getEffectivePathPermission(m.pubKeyId, scopePath) !== "none";
        if (!allowed) continue;

        const wrappedKey = await wrapCekForPeer(
          this.identity.ecdhPrivateJwk,
          this.identity.ecdhPublicJwk,
          m.ecdhJwk,
          freshKey
        );
        const wrapOp = await signLedgerOp(this.identity.signingPrivateJwk, {
          opId: crypto.randomUUID(),
          seq: this.ledger.getNextSeq(),
          op: "wrap_scope_key",
          targetPubKeyId: m.pubKeyId,
          scopePath,
          epoch: nextEpoch,
          wrappedKey,
          ts: Date.now(),
          actorPubKeyId: this.identity.pubKeyId,
        });
        await this.appendLedgerOp(wrapOp);
        opsToSend.push(wrapOp);
      }
    }

    if (this.isOwner()) await this.onSaveConfig();
    this.broadcastLedgerOps(opsToSend);
    for (const m of this.ledger.getMembers()) {
      if (!this.ledger.isActiveMember(m.pubKeyId)) {
        this.room?.disconnectPubKey(m.pubKeyId);
      }
    }
    this.onUiUpdate();
  }

  private getKeyForScope(scopePath: string): Uint8Array | null {
    return this.scopeKeys.get(scopePath)?.keyRaw ?? null;
  }

  private getKeyAndScopeForRelPath(relPath: string): { scopePath: string; keyRaw: Uint8Array } | null {
    const scopePath = this.ledger.getEncryptionScopeFor(relPath);
    const keyRaw = this.scopeKeys.get(scopePath)?.keyRaw;
    if (keyRaw) return { scopePath, keyRaw };
    // Fallback to parent scope if local peer hasn't rotated yet
    const rootKey = this.scopeKeys.get(".")?.keyRaw;
    if (rootKey && this.ledger.getEffectivePathPermission(this.identity.pubKeyId, relPath) !== "none") {
      return { scopePath: ".", keyRaw: rootKey };
    }
    return null;
  }

    private markSeenSig(sig: string): boolean {
    if (this.seenDocSigs.has(sig)) return false;
    this.seenDocSigs.add(sig);
    this.seenDocSigOrder.push(sig);
    if (this.seenDocSigOrder.length > 1000) {
      const old = this.seenDocSigOrder.shift()!;
      this.seenDocSigs.delete(old);
    }
    return true;
  }

  private forwardToOtherPeers(excludePeerId: string, msg: RoomWireMessage, relPath?: string) {
    if (!this.room) return;
    for (const pid of this.room.getOpenPeerIds()) {
      if (pid === excludePeerId) continue;
      if (relPath && relPath !== "Manifest") {
        const pk = this.room.getPeerPubKeyId(pid);
        if (pk && this.ledger.getEffectivePathPermission(pk, relPath) === "none") continue;
      }
      this.room.sendTo(pid, msg);
    }
  }

  private async handleWireMessage(remotePeerId: string, msg: RoomWireMessage) {
    if (msg.kind === "peer_intro") return;

    if (msg.kind === "ledger_ops") {
      const accepted = await this.ledger.mergeOps(msg.ops);
      if (accepted.length > 0) {
        this.ledgerArray.push(accepted.map((o) => JSON.stringify(o)));
        for (const pid of this.room?.getOpenPeerIds() ?? []) {
          if (pid !== remotePeerId) {
            this.room?.sendTo(pid, { kind: "ledger_ops", ops: accepted });
          }
        }
        const unlocked = await this.unwrapMyScopeKeys();
        this.onUiUpdate();
        if (unlocked) {
          this.requestAllDocSyncs(remotePeerId);
          this.broadcastAllAwareness(remotePeerId);
        }
        void this.reconcileManifestToDisk(unlocked ? remotePeerId : undefined);
      }
      return;
    }

    const remotePubKeyId = this.room?.getPeerPubKeyId(remotePeerId);

    if (msg.kind === "doc_sync_req") {
      if (msg.docId === META_DOC_ID) {
        if (remotePubKeyId && !this.ledger.isActiveMember(remotePubKeyId)) return;
        const diff = Y.encodeStateAsUpdate(this.metaDoc, base64ToUint8(msg.svB64));
        if (diff.length > 2 && this.ledger.hasAnyWritePermission(this.identity.pubKeyId)) {
          await this.sendDocUpdateOrChunks(META_DOC_ID, "Manifest", MANIFEST_SCOPE, diff, remotePeerId, true);
        }
        return;
      }

      const relPath = this.findRelPathByDocId(msg.docId);
      const entry = this.noteDocs.get(msg.docId);
      if (!entry || !relPath) return;
      if (remotePubKeyId && this.ledger.getEffectivePathPermission(remotePubKeyId, relPath) === "none") {
        return;
      }
      if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, relPath) !== "write") {
        return;
      }
      const diff = Y.encodeStateAsUpdate(entry.doc, base64ToUint8(msg.svB64));
      if (diff.length > 2) {
        const scopePath = this.ledger.getEncryptionScopeFor(relPath);
        await this.sendDocUpdateOrChunks(msg.docId, relPath, scopePath, diff, remotePeerId, true);
      }
      return;
    }

    if (msg.kind === "doc_update") {
      await this.applySignedDocCiphertext(
        remotePeerId,
        msg.docId,
        msg.relPath,
        msg.scopePath,
        msg.rawBytes,
        msg.epoch,
        msg.ivB64,
        msg.ciphertextB64,
        msg.authorPubKeyId,
        msg.sig,
        undefined,
        msg.hop ?? 0
      );
      return;
    }

    if (msg.kind === "doc_chunk") {
      let acc = this.incomingDocChunks.get(msg.transferId);
      if (!acc) {
        acc = {
          chunks: new Array(msg.totalChunks),
          received: 0,
          totalChunks: msg.totalChunks,
          rawBytes: msg.rawBytes,
        };
        this.incomingDocChunks.set(msg.transferId, acc);
      }
      if (acc.chunks[msg.index] === undefined) {
        acc.chunks[msg.index] = msg.chunkData;
        acc.received++;
      }

      const doneBytes = Math.min(
        msg.rawBytes,
        Math.round((acc.received / acc.totalChunks) * msg.rawBytes)
      );
      if (msg.docId !== META_DOC_ID) {
        const vaultDest = this.resolveVaultPath(msg.relPath);
        this.onTransferUpdate({
          id: msg.transferId,
          shareId: this.config.shareId,
          shareName: this.config.name,
          fileName: fileNameFromRel(msg.relPath, this.config.name),
          direction: "download",
          targetLabel: `to ${vaultDest}`,
          totalBytes: msg.rawBytes,
          completedBytes: doneBytes,
          status: acc.received === acc.totalChunks ? "done" : "active",
          updatedAt: Date.now(),
        });
      }

      if (acc.received === acc.totalChunks) {
        this.incomingDocChunks.delete(msg.transferId);
        const fullCipher = acc.chunks.join("");
        await this.applySignedDocCiphertext(
          remotePeerId,
          msg.docId,
          msg.relPath,
          msg.scopePath,
          msg.rawBytes,
          msg.epoch,
          msg.ivB64,
          fullCipher,
          msg.authorPubKeyId,
          msg.sig,
          msg.transferId
        );
      }
      return;
    }

    if (msg.kind === "blob_req") {
      if (remotePubKeyId && this.ledger.getEffectivePathPermission(remotePubKeyId, msg.relPath) === "none") {
        return;
      }
      if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, msg.relPath) !== "write") {
        return;
      }
      await this.sendBlobToPeer(remotePeerId, msg.relPath, msg.sha256);
      return;
    }

    if (msg.kind === "blob_missing") {
      this.blobReqSentAt.delete(msg.relPath);
      this.pendingBlobReq.delete(msg.relPath);
      this.activeBlobDownloads = Math.max(0, this.activeBlobDownloads - 1);
      this.onTransferUpdate({
        id: `req-blob-${msg.relPath}`,
        shareId: this.config.shareId,
        shareName: this.config.name,
        fileName: fileNameFromRel(msg.relPath, this.config.name),
        direction: "download",
        targetLabel: `unavailable on peer`,
        totalBytes: 0,
        completedBytes: 0,
        status: "done",
        updatedAt: Date.now(),
      });
      this.pumpBlobQueue();
      return;
    }

    if (msg.kind === "blob_chunk") {
      this.blobReqSentAt.set(msg.relPath, Date.now());
      if (this.ledger.getEffectivePathPermission(msg.authorPubKeyId, msg.relPath) !== "write") return;
      if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, msg.relPath) === "none") return;

      const signingJwk = this.ledger.getSigningJwk(msg.authorPubKeyId);
      const keyRaw = this.getKeyForScope(msg.scopePath);
      if (!signingJwk || !keyRaw) return;

      const sigPayload = `blob:${msg.sha256}:${msg.index}:${msg.totalChunks}:${msg.ivB64}:${msg.ciphertextB64}`;
      if (!(await verifyText(signingJwk, msg.sig, sigPayload))) return;

      try {
        const plainChunk = await decryptBytes(keyRaw, msg.ivB64, msg.ciphertextB64);
        let acc = this.incomingBlobChunks.get(msg.transferId);
        if (!acc) {
          acc = {
            chunks: new Array(msg.totalChunks),
            received: 0,
            totalChunks: msg.totalChunks,
            totalBytes: msg.totalBytes,
            receivedBytes: 0,
          };
          this.incomingBlobChunks.set(msg.transferId, acc);
        }
        if (!acc.chunks[msg.index]) {
          acc.chunks[msg.index] = plainChunk;
          acc.received++;
          acc.receivedBytes += plainChunk.length;
        }

        const vaultDest = this.resolveVaultPath(msg.relPath);
        const complete = acc.received === acc.totalChunks;
        this.onTransferUpdate({
          id: `req-blob-${msg.relPath}`,
          shareId: this.config.shareId,
          shareName: this.config.name,
          fileName: fileNameFromRel(msg.relPath, this.config.name),
          direction: "download",
          targetLabel: `to ${vaultDest}`,
          totalBytes: msg.totalBytes,
          completedBytes: complete ? msg.totalBytes : acc.receivedBytes,
          status: complete ? "done" : "active",
          updatedAt: Date.now(),
        });

        if (complete) {
          this.incomingBlobChunks.delete(msg.transferId);
          this.blobReqSentAt.delete(msg.relPath);
          this.pendingBlobReq.delete(msg.relPath);
          this.activeBlobDownloads = Math.max(0, this.activeBlobDownloads - 1);
          this.pumpBlobQueue();
          const merged = new Uint8Array(msg.totalBytes);
          let offset = 0;
          for (const ch of acc.chunks) {
            merged.set(ch, offset);
            offset += ch.length;
          }
          const digest = await sha256Hex(merged);
          if (digest === msg.sha256) {
            await this.writeBinaryWithConflictCheck(vaultDest, merged, msg.sha256);
          }
        }
      } catch {}
      return;
    }

    if (msg.kind === "mouse") {
      const keyRaw = this.getKeyForScope(msg.scopePath);
      if (!keyRaw) return;
      try {
        const pt = await decryptBytes(keyRaw, msg.ivB64, msg.ciphertextB64);
        const parsed = JSON.parse(new TextDecoder().decode(pt)) as Omit<RemoteMousePayload, "senderId">;
        const listeners = this.mouseListeners.get(msg.docId);
        if (listeners) {
          const full: RemoteMousePayload = { ...parsed, senderId: msg.fromPubKeyId };
          for (const cb of listeners) cb(full);
        }
        if ((msg.hop ?? 0) < 1) {
          const rel = this.findRelPathByDocId(msg.docId);
          this.forwardToOtherPeers(remotePeerId, { ...msg, hop: (msg.hop ?? 0) + 1 }, rel ?? undefined);
        }
      } catch {}
      return;
    }

    if (msg.kind === "awareness") {
      const entry = this.noteDocs.get(msg.docId);
      const keyRaw = this.getKeyForScope(msg.scopePath);
      if (!entry || !keyRaw) return;
      try {
        const update = await decryptBytes(keyRaw, msg.ivB64, msg.ciphertextB64);
        awarenessProtocol.applyAwarenessUpdate(entry.awareness, update, "remote");
        if ((msg.hop ?? 0) < 1) {
          const rel = this.findRelPathByDocId(msg.docId);
          this.forwardToOtherPeers(remotePeerId, { ...msg, hop: (msg.hop ?? 0) + 1 }, rel ?? undefined);
        }
      } catch {}
    }
  }

  private async applySignedDocCiphertext(
    _remotePeerId: string,
    docId: string,
    relPath: string,
    scopePath: string,
    rawBytes: number,
    epoch: number,
    ivB64: string,
    ciphertextB64: string,
    authorPubKeyId: string,
    sig: string,
    existingTransferId?: string,
    hop = 0
  ) {
    const actualRel = docId === META_DOC_ID ? "Manifest" : this.findRelPathByDocId(docId) ?? relPath;
    if (docId === META_DOC_ID) {
      if (!this.ledger.hasAnyWritePermission(authorPubKeyId)) return;
    } else {
      if (this.ledger.getEffectivePathPermission(authorPubKeyId, actualRel) !== "write") return;
      if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, actualRel) === "none") return;
    }

    const signingJwk = this.ledger.getSigningJwk(authorPubKeyId);
    const keyRaw = this.getKeyForScope(scopePath);
    if (!signingJwk || !keyRaw) return;

    const sigPayload = `${docId}:${scopePath}:${epoch}:${ivB64}:${ciphertextB64}`;
    if (!this.markSeenSig(sig)) return;
    if (!(await verifyText(signingJwk, sig, sigPayload))) return;

    if (!existingTransferId && hop < 1) {
      this.forwardToOtherPeers(
        _remotePeerId,
        {
          kind: "doc_update",
          docId,
          relPath: actualRel,
          scopePath,
          rawBytes,
          epoch,
          ivB64,
          ciphertextB64,
          authorPubKeyId,
          sig,
          hop: hop + 1,
        },
        actualRel
      );
    }

    try {
      const update = await decryptBytes(keyRaw, ivB64, ciphertextB64);
      if (docId === META_DOC_ID) {
        Y.applyUpdate(this.metaDoc, update, "remote");
        await this.reconcileManifestToDisk();
      } else {
        const entry = await this.ensureNoteDoc(docId, actualRel, true);
        Y.applyUpdate(entry.doc, update, "remote");

        const wasRequested = this.pendingSyncReq.delete(docId);
        const vaultDest = this.resolveVaultPath(actualRel);
        const isLiveOpen = this.onActiveEditorCheck(vaultDest);

        if (!existingTransferId && rawBytes > 2 && (wasRequested || (!isLiveOpen && rawBytes > 80))) {
          this.onTransferUpdate({
            id: `dl-${docId}-${Date.now()}`,
            shareId: this.config.shareId,
            shareName: this.config.name,
            fileName: fileNameFromRel(actualRel, this.config.name),
            direction: "download",
            targetLabel: `to ${vaultDest}`,
            totalBytes: rawBytes,
            completedBytes: rawBytes,
            status: "done",
            updatedAt: Date.now(),
          });
        }
        this.onRemoteTextUpdated?.(vaultDest, entry.doc.getText("content").toString());
        this.scheduleDiskFlush(actualRel, entry.doc);
      }
    } catch {}
  }

  private broadcastAllAwareness(remotePeerId?: string) {
    for (const docId of this.noteDocs.keys()) {
      this.broadcastAwarenessForDoc(docId, remotePeerId);
    }
  }

  private broadcastAwarenessForDoc(docId: string, remotePeerId?: string) {
    const relPath = this.findRelPathByDocId(docId);
    if (!relPath || !this.room) return;
    const keyInfo = this.getKeyAndScopeForRelPath(relPath);
    const entry = this.noteDocs.get(docId);
    if (!entry || !keyInfo) return;
    const keys = Array.from(entry.awareness.getStates().keys());
    if (keys.length === 0) return;
    const raw = awarenessProtocol.encodeAwarenessUpdate(entry.awareness, keys);
    void encryptBytes(keyInfo.keyRaw, raw).then((enc) => {
      const msg: RoomWireMessage = {
        kind: "awareness",
        docId,
        scopePath: keyInfo.scopePath,
        ivB64: enc.ivB64,
        ciphertextB64: enc.ciphertextB64,
      };
      if (remotePeerId) {
        this.room?.sendTo(remotePeerId, msg);
      } else {
        this.room?.broadcast(msg);
      }
    });
  }

    private getSortedManifestEntries(): Array<[string, FileMeta]> {
    const entries = Array.from(this.filesMap.entries());
    entries.sort(([relA, a], [relB, b]) => {
      if (a.deleted !== b.deleted) return a.deleted ? 1 : -1;
      const openA = this.onActiveEditorCheck(this.resolveVaultPath(relA)) ? 1 : 0;
      const openB = this.onActiveEditorCheck(this.resolveVaultPath(relB)) ? 1 : 0;
      if (openA !== openB) return openB - openA;
      const kindA = (a.kind ?? "crdt") === "crdt" ? 1 : 0;
      const kindB = (b.kind ?? "crdt") === "crdt" ? 1 : 0;
      if (kindA !== kindB) return kindB - kindA;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
    return entries;
  }

    private sweepStalledBlobs() {
    if (this.destroyed) return;
    const now = Date.now();
    let freed = false;
    for (const [relPath, ts] of this.blobReqSentAt.entries()) {
      if (now - ts > 12000) {
        this.blobReqSentAt.delete(relPath);
        this.pendingBlobReq.delete(relPath);
        this.activeBlobDownloads = Math.max(0, this.activeBlobDownloads - 1);
        freed = true;
      }
    }
    if (freed || (this.activeBlobDownloads < 2 && this.blobQueue.length > 0)) {
      this.pumpBlobQueue();
    }
  }

  public async forceRescan() {
    this.blobReqSentAt.clear();
    this.pendingBlobReq.clear();
    this.blobQueue = [];
    this.activeBlobDownloads = 0;
    this.pendingSyncReq.clear();

    if (this.ledger.hasAnyWritePermission(this.identity.pubKeyId)) {
      try {
        await this.scanLocalDiskOnStartup();
      } catch (err) {
        console.error("P2P rescan error:", err);
      }
    }

    const peers = this.room?.getOpenPeerIds() ?? [];
    for (const pid of peers) {
      this.broadcastLedgerOps(this.ledger.getOps(), pid);
      this.requestAllDocSyncs(pid);
    }
    await this.unwrapMyScopeKeys();
    await this.reconcileManifestToDisk(peers[0]);
    this.onUiUpdate();
  }

  private pumpBlobQueue() {
    if (!this.room) return;
    const openPeers = this.room.getOpenPeerIds();
    if (openPeers.length === 0) return;

    while (this.activeBlobDownloads < 2 && this.blobQueue.length > 0) {
      const next = this.blobQueue.shift()!;
      if (this.pendingBlobReq.has(next.relPath)) continue;
      const targetPeer =
        next.peerId && openPeers.includes(next.peerId) ? next.peerId : openPeers[0];
      this.pendingBlobReq.add(next.relPath);
      this.blobReqSentAt.set(next.relPath, Date.now());
      this.activeBlobDownloads++;
      const meta = this.filesMap.get(next.relPath);
      this.onTransferUpdate({
        id: `req-blob-${next.relPath}`,
        shareId: this.config.shareId,
        shareName: this.config.name,
        fileName: fileNameFromRel(next.relPath, this.config.name),
        direction: "download",
        targetLabel: `to ${this.resolveVaultPath(next.relPath)}`,
        totalBytes: meta?.size ?? 0,
        completedBytes: 0,
        status: "active",
        updatedAt: Date.now(),
      });
      this.room.sendTo(targetPeer, {
        kind: "blob_req",
        relPath: next.relPath,
        sha256: next.sha256,
      });
    }
  }

  private requestAllDocSyncs(remotePeerId: string) {
    if (!this.scopeKeys.has(MANIFEST_SCOPE)) return;
    this.room?.sendTo(remotePeerId, {
      kind: "doc_sync_req",
      docId: META_DOC_ID,
      svB64: uint8ToBase64(Y.encodeStateVector(this.metaDoc)),
    });
    for (const [rel, meta] of this.getSortedManifestEntries()) {
      if (meta.deleted || (meta.kind ?? "crdt") !== "crdt") continue;
      const entry = this.noteDocs.get(meta.docId);
      if (!entry) continue;
      if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, rel) === "none") continue;
      this.pendingSyncReq.add(meta.docId);
      this.room?.sendTo(remotePeerId, {
        kind: "doc_sync_req",
        docId: meta.docId,
        svB64: uint8ToBase64(Y.encodeStateVector(entry.doc)),
      });
    }
  }

  private requestDocSyncFromPeers(docId: string, specificPeerId?: string) {
    if (!this.room) return;
    const entry = this.noteDocs.get(docId);
    if (!entry) return;
    this.pendingSyncReq.add(docId);
    const req: RoomWireMessage = {
      kind: "doc_sync_req",
      docId,
      svB64: uint8ToBase64(Y.encodeStateVector(entry.doc)),
    };
    if (specificPeerId) {
      this.room.sendTo(specificPeerId, req);
    } else {
      this.room.broadcast(req);
    }
  }

  private async sendDocUpdateOrChunks(
    docId: string,
    relPath: string,
    requestedScopePath: string,
    update: Uint8Array,
    targetPeerId?: string,
    isSyncResponse = false
  ) {
    const isMeta = docId === META_DOC_ID;
    if (isMeta) {
      if (!this.ledger.hasAnyWritePermission(this.identity.pubKeyId)) return;
    } else {
      if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, relPath) !== "write") return;
    }

    const keyRaw = this.getKeyForScope(requestedScopePath);
    if (!keyRaw) return;

    const allTargets = targetPeerId ? [targetPeerId] : this.room?.getOpenPeerIds() ?? [];
    const targets = allTargets.filter((pid) => {
      const pk = this.room?.getPeerPubKeyId(pid);
      if (!pk) return true;
      return isMeta
        ? this.ledger.isActiveMember(pk)
        : this.ledger.getEffectivePathPermission(pk, relPath) !== "none";
    });
    if (targets.length === 0) return;

    const epoch = this.ledger.getScopeEpoch(requestedScopePath);
    const enc = await encryptBytes(keyRaw, update);
    const sigPayload = `${docId}:${requestedScopePath}:${epoch}:${enc.ivB64}:${enc.ciphertextB64}`;
    const sig = await signText(this.identity.signingPrivateJwk, sigPayload);
    const rawBytes = update.length;
    const targetLabel =
      targets.length === 1
        ? `to ${this.room?.getPeerName(targets[0]) ?? "peer"}`
        : `to ${targets.length} peers`;

    if (enc.ciphertextB64.length <= CHUNK_CHARS) {
      const msg: RoomWireMessage = {
        kind: "doc_update",
        docId,
        relPath,
        scopePath: requestedScopePath,
        rawBytes,
        epoch,
        ivB64: enc.ivB64,
        ciphertextB64: enc.ciphertextB64,
        authorPubKeyId: this.identity.pubKeyId,
        sig,
      };
      for (const peerId of targets) this.room?.sendTo(peerId, msg);

      const isLiveOpen = !isMeta && this.onActiveEditorCheck(this.resolveVaultPath(relPath));
      if (!isMeta && rawBytes > 40 && (isSyncResponse || !isLiveOpen)) {
        this.onTransferUpdate({
          id: `ul-${docId}-${Date.now()}`,
          shareId: this.config.shareId,
          shareName: this.config.name,
          fileName: fileNameFromRel(relPath, this.config.name),
          direction: "upload",
          targetLabel,
          totalBytes: rawBytes,
          completedBytes: rawBytes,
          status: "done",
          updatedAt: Date.now(),
        });
      }
      return;
    }

    const totalChunks = Math.ceil(enc.ciphertextB64.length / CHUNK_CHARS);
    const transferId = `ul-${docId}-${crypto.randomUUID().slice(0, 8)}`;
    this.activeCrdtSends++;
    try {
    for (let i = 0; i < totalChunks; i++) {
      for (const peerId of targets) {
        await this.room?.waitForLowBuffer(peerId, false, 65536);
      }
      const slice = enc.ciphertextB64.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
      const chunkMsg: RoomWireMessage = {
        kind: "doc_chunk",
        transferId,
        docId,
        relPath,
        scopePath: requestedScopePath,
        rawBytes,
        epoch,
        ivB64: enc.ivB64,
        index: i,
        totalChunks,
        chunkData: slice,
        authorPubKeyId: this.identity.pubKeyId,
        sig,
      };
      for (const peerId of targets) this.room?.sendTo(peerId, chunkMsg);

      if (!isMeta) {
        const done = i === totalChunks - 1;
        this.onTransferUpdate({
          id: transferId,
          shareId: this.config.shareId,
          shareName: this.config.name,
          fileName: fileNameFromRel(relPath, this.config.name),
          direction: "upload",
          targetLabel,
          totalBytes: rawBytes,
          completedBytes: done ? rawBytes : Math.round(((i + 1) / totalChunks) * rawBytes),
          status: done ? "done" : "active",
          updatedAt: Date.now(),
        });
      }
    }
    } finally {
      this.activeCrdtSends = Math.max(0, this.activeCrdtSends - 1);
    }
  }

  private async sendBlobToPeer(remotePeerId: string, relPath: string, expectedSha: string) {
    if (!this.config.localPath) return;
    const keyInfo = this.getKeyAndScopeForRelPath(relPath);
    if (!keyInfo) {
      this.room?.sendTo(remotePeerId, { kind: "blob_missing", relPath, sha256: expectedSha });
      return;
    }

    const vaultPath = this.resolveVaultPath(relPath);
    const abs = this.app.vault.getAbstractFileByPath(vaultPath);
    if (!(abs instanceof TFile)) {
      this.room?.sendTo(remotePeerId, { kind: "blob_missing", relPath, sha256: expectedSha });
      return;
    }

    const buf = await this.app.vault.readBinary(abs);
    const bytes = new Uint8Array(buf);
    const digest = await sha256Hex(bytes);
    if (digest !== expectedSha) {
      this.room?.sendTo(remotePeerId, { kind: "blob_missing", relPath, sha256: expectedSha });
      return;
    }

    const totalChunks = Math.max(1, Math.ceil(bytes.length / BLOB_CHUNK_BYTES));
    const transferId = `ul-blob-${crypto.randomUUID().slice(0, 8)}`;
    const peerLabel = `to ${this.room?.getPeerName(remotePeerId) ?? "peer"}`;

    let sentBytes = 0;
    for (let i = 0; i < totalChunks; i++) {
      if (this.destroyed) return;
      while (this.activeCrdtSends > 0 && !this.destroyed) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await this.room?.waitForLowBuffer(remotePeerId, true, 49152);
      const slice = bytes.subarray(i * BLOB_CHUNK_BYTES, (i + 1) * BLOB_CHUNK_BYTES);
      const enc = await encryptBytes(keyInfo.keyRaw, slice);
      const sigPayload = `blob:${digest}:${i}:${totalChunks}:${enc.ivB64}:${enc.ciphertextB64}`;
      const sig = await signText(this.identity.signingPrivateJwk, sigPayload);

      this.room?.sendTo(remotePeerId, {
        kind: "blob_chunk",
        transferId,
        relPath,
        scopePath: keyInfo.scopePath,
        sha256: digest,
        totalBytes: bytes.length,
        index: i,
        totalChunks,
        ivB64: enc.ivB64,
        ciphertextB64: enc.ciphertextB64,
        authorPubKeyId: this.identity.pubKeyId,
        sig,
      });

      sentBytes += slice.length;
      const done = i === totalChunks - 1;
      this.onTransferUpdate({
        id: transferId,
        shareId: this.config.shareId,
        shareName: this.config.name,
        fileName: fileNameFromRel(relPath, this.config.name),
        direction: "upload",
        targetLabel: peerLabel,
        totalBytes: bytes.length,
        completedBytes: done ? bytes.length : sentBytes,
        status: done ? "done" : "active",
        updatedAt: Date.now(),
      });
    }
  }

  private findRelPathByDocId(docId: string): string | null {
    for (const [relPath, meta] of this.filesMap.entries()) {
      if (meta.docId === docId && !meta.deleted) return relPath;
    }
    return null;
  }

  public resolveRelPath(vaultPath: string): string | null {
    const clean = normalizePath(vaultPath);
    const root = normalizePath(this.config.localPath);
    if (!root) return null;
    if (this.config.type === "note") {
      return clean === root ? "." : null;
    }
    if (root === "/") {
      if (clean.startsWith(".obsidian/") || clean === ".obsidian" || clean.startsWith(".p2p-trash/")) {
        return null;
      }
      return clean;
    }
    if (clean.startsWith(root + "/")) {
      const rel = clean.slice(root.length + 1);
      if (rel.startsWith(".obsidian/") || rel === ".obsidian") return null;
      return rel;
    }
    return null;
  }

  public resolveVaultPath(relPath: string): string {
    const root = normalizePath(this.config.localPath);
    if (this.config.type === "note" || relPath === ".") return root;
    if (root === "/") return normalizePath(relPath);
    return normalizePath(`${root}/${relPath}`);
  }

  private async ensureNoteDoc(docId: string, relPath: string, skipInitialFlush = false) {
    let entry = this.noteDocs.get(docId);
    if (entry) return entry;

    const doc = new Y.Doc();
    const persist = new IndexeddbPersistence(`p2p-note-${this.config.shareId}-${docId}`, doc);
    const awareness = new awarenessProtocol.Awareness(doc);
    awareness.setLocalStateField("user", {
      name: this.getDisplayName() || "Peer",
      color: this.myColor,
      colorLight: `${this.myColor}33`,
    });

    entry = { doc, persist, awareness };
    this.noteDocs.set(docId, entry);
    await persist.whenSynced;

    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "remote") return;
      const curRel = this.findRelPathByDocId(docId) ?? relPath;
      if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, curRel) === "write") {
        const scopePath = this.ledger.getEncryptionScopeFor(curRel);
        void this.sendDocUpdateOrChunks(docId, curRel, scopePath, update);
        const now = Date.now();
        const lastBump = this.lastManifestBump.get(curRel) ?? 0;
        if (now - lastBump > 15000) {
          this.lastManifestBump.set(curRel, now);
          const meta = this.filesMap.get(curRel);
          if (meta && !meta.deleted) {
            this.filesMap.set(curRel, { ...meta, updatedAt: now });
          }
        }
      }
    });

    awareness.on(
      "update",
      (
        { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown
      ) => {
        if (origin === "remote") return;
        const curRel = this.findRelPathByDocId(docId) ?? relPath;
        const keyInfo = this.getKeyAndScopeForRelPath(curRel);
        if (!keyInfo) return;
        const changed = added.concat(updated, removed);
        const raw = awarenessProtocol.encodeAwarenessUpdate(awareness, changed);
        void encryptBytes(keyInfo.keyRaw, raw).then((enc) => {
          this.room?.broadcast({
            kind: "awareness",
            docId,
            scopePath: keyInfo.scopePath,
            ivB64: enc.ivB64,
            ciphertextB64: enc.ciphertextB64,
          });
        });
      }
    );

    if (!skipInitialFlush) {
      await this.flushDocToDiskIfMounted(relPath, doc);
    }
    return entry;
  }

  public createMouseChannel(docId: string, relPath: string): MouseChannel {
    return {
      send: (mouse: MouseState | null) => {
        if (!this.room || this.room.getOpenPeerCount() === 0) return;
        const keyInfo = this.getKeyAndScopeForRelPath(relPath);
        if (!keyInfo) return;
        const payload = JSON.stringify({
          name: this.getDisplayName() || "Peer",
          color: this.myColor,
          mouse,
        });
        void encryptBytes(keyInfo.keyRaw, new TextEncoder().encode(payload)).then((enc) => {
          this.room?.broadcast({
            kind: "mouse",
            docId,
            scopePath: keyInfo.scopePath,
            ivB64: enc.ivB64,
            ciphertextB64: enc.ciphertextB64,
            fromPubKeyId: this.identity.pubKeyId,
          });
        });
      },
      subscribe: (cb: (p: RemoteMousePayload) => void) => {
        let set = this.mouseListeners.get(docId);
        if (!set) {
          set = new Set();
          this.mouseListeners.set(docId, set);
        }
        set.add(cb);
        return () => {
          set?.delete(cb);
        };
      },
    };
  }

  public async getBindingForVaultPath(vaultPath: string): Promise<{
    ytext: Y.Text;
    awareness: awarenessProtocol.Awareness;
    mouseChannel: MouseChannel;
    canWrite: boolean;
    permLabel: string;
  } | null> {
    if (!vaultPath.toLowerCase().endsWith(".md")) return null;
    const relPath = this.resolveRelPath(vaultPath);
    if (relPath === null) return null;
    const perm = this.ledger.getEffectivePathPermission(this.identity.pubKeyId, relPath);
    if (perm === "none") return null;

    const meta = this.filesMap.get(relPath);
    if (!meta || meta.deleted || (meta.kind ?? "crdt") !== "crdt") return null;
    const entry = await this.ensureNoteDoc(meta.docId, relPath, true);
    this.broadcastAwarenessForDoc(meta.docId);
    return {
      ytext: entry.doc.getText("content"),
      awareness: entry.awareness,
      mouseChannel: this.createMouseChannel(meta.docId, relPath),
      canWrite: perm === "write",
      permLabel: perm === "write" ? "Write" : "Read-Only",
    };
  }

  private async scanLocalDiskOnStartup() {
    const root = normalizePath(this.config.localPath);
    if (!root) return;
    const abs = this.app.vault.getAbstractFileByPath(root);
    const files: TFile[] = [];

    if (this.config.type === "note" && abs instanceof TFile) {
      files.push(abs);
    } else if (this.config.type === "folder" && abs instanceof TFolder) {
      files.push(...this.collectAllFiles(abs));
    }

    for (const file of files) {
      const relPath = this.resolveRelPath(file.path);
      if (relPath === null) continue;
      if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, relPath) !== "write") {
        continue;
      }
      const existingMeta = this.filesMap.get(relPath);

      if (isCrdtExtension(file.extension)) {
        const content = await this.app.vault.read(file);
        if (!existingMeta || existingMeta.deleted) {
          const docId = this.config.type === "note" ? this.config.shareId : crypto.randomUUID();
          const entry = await this.ensureNoteDoc(docId, relPath, true);
          const ytext = entry.doc.getText("content");
          if (ytext.length === 0 && content.length > 0) {
            entry.doc.transact(() => ytext.insert(0, content), "seed");
          }
          this.filesMap.set(relPath, {
            kind: "crdt",
            docId,
            size: new TextEncoder().encode(content).length,
            deleted: false,
            updatedAt: file.stat.mtime || Date.now(),
          });
        } else if (file.stat.mtime > existingMeta.updatedAt + 2000) {
          const entry = await this.ensureNoteDoc(existingMeta.docId, relPath, true);
          const ytext = entry.doc.getText("content");
          if (ytext.toString() !== content) {
            entry.doc.transact(() => applyMinimalDiffToYText(ytext, content), "disk");
            this.filesMap.set(relPath, {
              ...existingMeta,
              size: new TextEncoder().encode(content).length,
              updatedAt: file.stat.mtime,
            });
          }
        }
      } else {
        const buf = await this.app.vault.readBinary(file);
        const digest = await sha256Hex(new Uint8Array(buf));
        this.lastSyncedBlobSha.set(file.path, digest);
        this.lastSyncedBlobSize.set(file.path, buf.byteLength);
        if (!existingMeta || existingMeta.deleted || existingMeta.sha256 !== digest) {
          this.filesMap.set(relPath, {
            kind: "blob",
            docId: digest,
            sha256: digest,
            size: buf.byteLength,
            deleted: false,
            updatedAt: file.stat.mtime || Date.now(),
          });
        }
      }
    }
  }

  private collectAllFiles(folder: TFolder): TFile[] {
    const out: TFile[] = [];
    for (const child of folder.children) {
      if (child instanceof TFile) {
        if (!child.path.includes("/.obsidian/") && !child.path.startsWith(".obsidian/")) {
          out.push(child);
        }
      } else if (child instanceof TFolder) {
        if (child.name !== ".obsidian" && child.name !== ".p2p-trash") {
          out.push(...this.collectAllFiles(child));
        }
      }
    }
    return out;
  }

  public async reconcileManifestToDisk(specificPeerId?: string) {
    if (!this.config.localPath) return;
    if (this.reconciling) {
      this.reconcileQueued = true;
      return;
    }
    this.reconciling = true;
    try {
    do {
      this.reconcileQueued = false;

    for (const [relPath, meta] of this.filesMap.entries()) {
      const vaultPath = this.resolveVaultPath(relPath);
      const myPerm = this.ledger.getEffectivePathPermission(this.identity.pubKeyId, relPath);

      if (meta.deleted || myPerm === "none") {
        const existing = this.app.vault.getAbstractFileByPath(vaultPath);
        if (existing instanceof TFile) {
          if (meta.deleted) {
            const movedToRel = this.findRelPathByDocId(meta.docId);
            if (
              movedToRel &&
              movedToRel !== relPath &&
              this.ledger.getEffectivePathPermission(this.identity.pubKeyId, movedToRel) !== "none"
            ) {
              const movedVaultPath = this.resolveVaultPath(movedToRel);
              if (!this.app.vault.getAbstractFileByPath(movedVaultPath)) {
                await this.ensureParentFolders(movedVaultPath);
                this.writingPaths.add(vaultPath);
                this.writingPaths.add(movedVaultPath);
                try {
                  await this.app.vault.rename(existing, movedVaultPath);
                  await this.cleanupEmptyParents(existing.parent, normalizePath(this.config.localPath));
                } finally {
                  window.setTimeout(() => {
                    this.writingPaths.delete(vaultPath);
                    this.writingPaths.delete(movedVaultPath);
                  }, 200);
                }
                continue;
              }
            }
          }
          await this.moveToSafeTrash(existing, relPath);
        }
        continue;
      }

      const kind = meta.kind ?? "crdt";
      if (kind === "crdt") {
        const existedBefore = this.noteDocs.has(meta.docId);
        const entry = await this.ensureNoteDoc(meta.docId, relPath, true);
        const localText = entry.doc.getText("content").toString();

        if (!existedBefore || (specificPeerId && localText.length === 0) || ((meta.size ?? 0) > 0 && localText.length === 0)) {
          this.requestDocSyncFromPeers(meta.docId, specificPeerId);
        }

        if (localText.length > 0 || (meta.size ?? 0) === 0) {
          await this.flushDocToDiskIfMounted(relPath, entry.doc);
        }
      } else if (kind === "blob" && meta.sha256) {
        const existing = this.app.vault.getAbstractFileByPath(vaultPath);
        let needsDownload = true;
        if (existing instanceof TFile) {
          if (
            this.lastSyncedBlobSha.get(vaultPath) === meta.sha256 &&
            this.lastSyncedBlobSize.get(vaultPath) === existing.stat.size
          ) {
            needsDownload = false;
          } else {
            const buf = await this.app.vault.readBinary(existing);
            const localSha = await sha256Hex(new Uint8Array(buf));
            this.lastSyncedBlobSha.set(vaultPath, localSha);
            this.lastSyncedBlobSize.set(vaultPath, buf.byteLength);
            if (localSha === meta.sha256) {
              needsDownload = false;
            }
          }
        }
        if (
          needsDownload &&
          !this.pendingBlobReq.has(relPath) &&
          !this.blobQueue.some((q) => q.relPath === relPath)
        ) {
          this.blobQueue.push({ relPath, sha256: meta.sha256, peerId: specificPeerId });
          this.pumpBlobQueue();
        }
      }
    }
    } while (this.reconcileQueued && !this.destroyed);
    } finally {
      this.reconciling = false;
    }
  }

  private async moveToSafeTrash(file: TFile, relPath: string) {
    const parent = file.parent;
    const baseTrash = `.p2p-trash/${this.config.shareId}/${relPath}`;
    let targetPath = normalizePath(baseTrash);
    if (this.app.vault.getAbstractFileByPath(targetPath)) {
      const dot = targetPath.lastIndexOf(".");
      const ts = Date.now();
      targetPath =
        dot > targetPath.lastIndexOf("/")
          ? `${targetPath.slice(0, dot)}.${ts}${targetPath.slice(dot)}`
          : `${targetPath}.${ts}`;
    }

    await this.ensureParentFolders(targetPath);
    this.writingPaths.add(file.path);
    this.writingPaths.add(targetPath);
    try {
      await this.app.vault.rename(file, targetPath);
      await this.cleanupEmptyParents(parent, normalizePath(this.config.localPath));
    } finally {
      window.setTimeout(() => {
        this.writingPaths.delete(file.path);
        this.writingPaths.delete(targetPath);
      }, 200);
    }
  }

  private async cleanupEmptyParents(folder: TFolder | null, stopAtRoot: string) {
    let cur = folder;
    while (cur && cur.path && normalizePath(cur.path) !== stopAtRoot && cur.path !== "/") {
      if (cur.children.length > 0) break;
      const parent = cur.parent;
      await this.app.vault.delete(cur).catch(() => {});
      cur = parent;
    }
  }

  private scheduleDiskFlush(relPath: string, doc: Y.Doc) {
    if (!this.config.localPath) return;
    const prev = this.diskFlushTimers.get(relPath);
    if (prev !== undefined) clearTimeout(prev);
    const timer = window.setTimeout(() => {
      this.diskFlushTimers.delete(relPath);
      void this.flushDocToDiskIfMounted(relPath, doc);
    }, 250);
    this.diskFlushTimers.set(relPath, timer);
  }

  private async flushDocToDiskIfMounted(relPath: string, doc: Y.Doc) {
    if (!this.config.localPath) return;
    if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, relPath) === "none") return;
    const vaultPath = this.resolveVaultPath(relPath);
    if (this.onActiveEditorCheck(vaultPath)) return;

    const text = doc.getText("content").toString();
    const existing = this.app.vault.getAbstractFileByPath(vaultPath);
    this.writingPaths.add(vaultPath);
    try {
      if (existing instanceof TFile) {
        const current = await this.app.vault.read(existing);
        if (current !== text) {
          await this.app.vault.modify(existing, text);
        }
      } else if (!existing) {
        await this.ensureParentFolders(vaultPath);
        await this.app.vault.create(vaultPath, text);
      }
    } finally {
      window.setTimeout(() => this.writingPaths.delete(vaultPath), 200);
    }
  }

  private async writeBinaryWithConflictCheck(vaultPath: string, bytes: Uint8Array, remoteSha: string) {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const existing = this.app.vault.getAbstractFileByPath(vaultPath);
    this.writingPaths.add(vaultPath);
    try {
      if (existing instanceof TFile) {
        const curBuf = await this.app.vault.readBinary(existing);
        const curSha = await sha256Hex(new Uint8Array(curBuf));
        const lastKnown = this.lastSyncedBlobSha.get(vaultPath);
        if (curSha !== remoteSha && lastKnown !== curSha) {
          const ext = existing.extension ? `.${existing.extension}` : "";
          const base = existing.path.slice(0, existing.path.length - ext.length);
          const conflictPath = normalizePath(`${base}.conflict.${Date.now()}${ext}`);
          this.writingPaths.add(conflictPath);
          await this.app.vault.rename(existing, conflictPath);
          window.setTimeout(() => this.writingPaths.delete(conflictPath), 200);
          new Notice(`P2P binary conflict: kept local copy at ${conflictPath}`);
          await this.app.vault.createBinary(vaultPath, ab);
        } else {
          await this.app.vault.modifyBinary(existing, ab);
        }
      } else if (!existing) {
        await this.ensureParentFolders(vaultPath);
        await this.app.vault.createBinary(vaultPath, ab);
      }
      this.lastSyncedBlobSha.set(vaultPath, remoteSha);
      this.lastSyncedBlobSize.set(vaultPath, bytes.length);
    } finally {
      window.setTimeout(() => this.writingPaths.delete(vaultPath), 200);
    }
  }

  private async ensureParentFolders(filePath: string) {
    const parts = normalizePath(filePath).split("/");
    parts.pop();
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(acc)) {
        await this.app.vault.createFolder(acc).catch(() => {});
      }
    }
  }

  public async handleLocalFileCreateOrModify(file: TFile) {
    if (this.writingPaths.has(file.path)) return;
    const relPath = this.resolveRelPath(file.path);
    if (relPath === null) return;
    if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, relPath) !== "write") return;

    if (isCrdtExtension(file.extension)) {
      const existingMeta = this.filesMap.get(relPath);
      if (this.onActiveEditorCheck(file.path) && existingMeta && !existingMeta.deleted) {
        return;
      }

      const content = await this.app.vault.read(file);
      const byteLen = new TextEncoder().encode(content).length;
      let meta = existingMeta;
      if (!meta || meta.deleted || (meta.kind ?? "crdt") !== "crdt") {
        const docId = this.config.type === "note" ? this.config.shareId : crypto.randomUUID();
        meta = {
          kind: "crdt",
          docId,
          size: byteLen,
          deleted: false,
          updatedAt: Date.now(),
        };
        this.filesMap.set(relPath, meta);
      } else if (meta.size !== byteLen) {
        this.filesMap.set(relPath, { ...meta, size: byteLen, updatedAt: Date.now() });
      }
      const entry = await this.ensureNoteDoc(meta.docId, relPath, true);
      const ytext = entry.doc.getText("content");
      if (ytext.toString() !== content) {
        entry.doc.transact(() => applyMinimalDiffToYText(ytext, content), "disk");
      }
    } else {
      const buf = await this.app.vault.readBinary(file);
      const digest = await sha256Hex(new Uint8Array(buf));
      this.lastSyncedBlobSha.set(file.path, digest);
      const existing = this.filesMap.get(relPath);
      if (!existing || existing.deleted || existing.sha256 !== digest) {
        this.filesMap.set(relPath, {
          kind: "blob",
          docId: digest,
          sha256: digest,
          size: buf.byteLength,
          deleted: false,
          updatedAt: Date.now(),
        });
      }
    }
  }

  public async handleLocalFileDelete(filePath: string) {
    if (this.writingPaths.has(filePath)) return;
    const relPath = this.resolveRelPath(filePath);
    if (relPath === null) return;
    if (this.ledger.getEffectivePathPermission(this.identity.pubKeyId, relPath) !== "write") return;
    const meta = this.filesMap.get(relPath);
    if (meta && !meta.deleted) {
      this.filesMap.set(relPath, { ...meta, deleted: true, updatedAt: Date.now() });
    }
  }

  public async handleLocalFileRename(file: TFile, oldPath: string) {
    if (this.writingPaths.has(file.path) || this.writingPaths.has(oldPath)) return;

    const oldRel = this.resolveRelPath(oldPath);
    const newRel = this.resolveRelPath(file.path);

    if (
      oldRel !== null &&
      newRel !== null &&
      this.ledger.getEffectivePathPermission(this.identity.pubKeyId, oldRel) === "write" &&
      this.ledger.getEffectivePathPermission(this.identity.pubKeyId, newRel) === "write"
    ) {
      const oldMeta = this.filesMap.get(oldRel);
      if (oldMeta && !oldMeta.deleted) {
        this.metaDoc.transact(() => {
          this.filesMap.set(newRel, { ...oldMeta, updatedAt: Date.now() });
          this.filesMap.set(oldRel, { ...oldMeta, deleted: true, updatedAt: Date.now() });
        });
        if (isCrdtExtension(file.extension)) {
          const entry = await this.ensureNoteDoc(oldMeta.docId, newRel, true);
          const content = await this.app.vault.read(file);
          const ytext = entry.doc.getText("content");
          if (ytext.toString() !== content) {
            entry.doc.transact(() => applyMinimalDiffToYText(ytext, content), "disk");
          }
        }
        return;
      }
    }

    await this.handleLocalFileDelete(oldPath);
    await this.handleLocalFileCreateOrModify(file);
  }

  public destroy() {
    this.destroyed = true;
    if (this.blobWatchdog !== null) {
      clearInterval(this.blobWatchdog);
      this.blobWatchdog = null;
    }
    for (const timer of this.diskFlushTimers.values()) clearTimeout(timer);
    this.diskFlushTimers.clear();
    this.room?.destroy();
    this.room = null;
    for (const entry of this.noteDocs.values()) {
      void entry.persist.destroy();
      entry.doc.destroy();
    }
    this.noteDocs.clear();
    void this.metaPersist.destroy();
    this.metaDoc.destroy();
    void this.ledgerPersist.destroy();
    this.ledgerDoc.destroy();
  }
}
