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
import { PermissionLedger, signLedgerOp } from "./ledger";
import type {
  EffectivePermissions,
  LedgerOp,
  ShareConfig,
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
  private lastSyncedBlobSha = new Map<string, string>();

  private room: WebRTCRoom | null = null;
  private cekRaw: Uint8Array | null = null;
  private cekEpoch = 0;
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
    private onActiveEditorCheck: (vaultPath: string) => boolean
  ) {
    this.ledger = new PermissionLedger(config.ownerPubKeyId, config.ownerSigningJwk);
    this.ledgerPersist = new IndexeddbPersistence(`p2p-ledger-${config.shareId}`, this.ledgerDoc);
    this.ledgerArray = this.ledgerDoc.getArray<string>("ops");

    this.metaPersist = new IndexeddbPersistence(`p2p-meta-${config.shareId}`, this.metaDoc);
    this.filesMap = this.metaDoc.getMap<FileMeta>("files");
  }

  public getPeerCount(): number {
    return this.peerCount;
  }

  public getMyPermissions(): EffectivePermissions {
    return this.ledger.getEffectivePermissions(this.identity.pubKeyId);
  }

  public getMyRoleLabel(): string {
    return this.ledger.formatRoleLabel(this.identity.pubKeyId);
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

    if (this.config.ownerPubKeyId === this.identity.pubKeyId && this.ledger.getOps().length === 0) {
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

    if (this.config.ownerCekB64) {
      this.cekRaw = base64ToUint8(this.config.ownerCekB64);
      this.cekEpoch = 1;
    }
    await this.tryUnwrapMyKey();

    if (!this.cekRaw && this.config.ownerPubKeyId === this.identity.pubKeyId) {
      const fresh = await generateRawCek();
      this.cekRaw = fresh;
      this.cekEpoch = this.ledger.getEpoch();
      this.config.ownerCekB64 = uint8ToBase64(fresh);
      await this.onSaveConfig();
    }

    for (const [relPath, meta] of this.filesMap.entries()) {
      if (!meta.deleted && (meta.kind ?? "crdt") === "crdt") {
        await this.ensureNoteDoc(meta.docId, relPath, true);
      }
    }

    if (this.ledger.isAuthorizedWriter(this.identity.pubKeyId)) {
      await this.scanLocalDiskOnStartup();
    }

    this.filesMap.observe(() => {
      void this.reconcileManifestToDisk();
    });

    this.metaDoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "remote") return;
      void this.sendDocUpdateOrChunks(META_DOC_ID, "Manifest", update);
    });

    if (this.config.enabled) {
      this.connectRoom();
    }
    this.onUiUpdate();
  }

  private connectRoom() {
    if (this.room || this.destroyed) return;
    this.room = new WebRTCRoom(
      this.config.signalingUrl,
      this.config.shareId,
      this.identity,
      {
        onPeerOpen: (remotePeerId) => {
          this.room?.sendTo(remotePeerId, {
            kind: "peer_intro",
            pubKeyId: this.identity.pubKeyId,
            name: this.getDisplayName(),
          });
          this.room?.sendTo(remotePeerId, {
            kind: "ledger_ops",
            ops: this.ledger.getOps(),
          });
          this.requestAllDocSyncs(remotePeerId);
          this.broadcastAllAwareness(remotePeerId);
          void this.reconcileManifestToDisk(remotePeerId);
        },
        onMessage: (remotePeerId, msg) => {
          void this.handleWireMessage(remotePeerId, msg);
        },
        onPeersChanged: (count) => {
          this.peerCount = count;
          this.onUiUpdate();
        },
      }
    );
  }

  private async tryUnwrapMyKey(): Promise<boolean> {
    if (!this.ledger.isAuthorizedReader(this.identity.pubKeyId)) {
      if (this.config.ownerPubKeyId !== this.identity.pubKeyId) {
        this.cekRaw = null;
      }
      return false;
    }
    const wrapped = this.ledger.getWrappedKeyFor(this.identity.pubKeyId);
    if (!wrapped || wrapped.epoch <= this.cekEpoch) return false;
    try {
      this.cekRaw = await unwrapCekFromPeer(this.identity.ecdhPrivateJwk, wrapped.wrappedCek);
      this.cekEpoch = wrapped.epoch;
      if (this.config.ownerPubKeyId === this.identity.pubKeyId) {
        this.config.ownerCekB64 = uint8ToBase64(this.cekRaw);
        await this.onSaveConfig();
      }
      return true;
    } catch {
      return false;
    }
  }

  private async appendLedgerOp(op: LedgerOp) {
    const merged = await this.ledger.mergeOps([op]);
    if (merged) {
      this.ledgerArray.push([JSON.stringify(op)]);
    }
  }

  public async addMemberByKey(
    bundle: UserKeyBundle,
    canWrite: boolean,
    canShare: boolean,
    customName?: string
  ) {
    const myPerms = this.getMyPermissions();
    if (!myPerms.canShare || !this.cekRaw) {
      throw new Error("You do not have permission to share or manage members.");
    }
    if (bundle.pubKeyId === this.identity.pubKeyId) {
      throw new Error("You are already a member.");
    }

    const effectiveWrite = canWrite && myPerms.canWrite;
    const effectiveShare = canShare && myPerms.canShare;

    const wrappedCek = await wrapCekForPeer(
      this.identity.ecdhPrivateJwk,
      this.identity.ecdhPublicJwk,
      bundle.ecdhPublicJwk,
      this.cekRaw
    );
    const op = await signLedgerOp(this.identity.signingPrivateJwk, {
      opId: crypto.randomUUID(),
      seq: this.ledger.getNextSeq(),
      op: "grant",
      targetPubKeyId: bundle.pubKeyId,
      targetSigningJwk: bundle.signingPublicJwk,
      targetEcdhJwk: bundle.ecdhPublicJwk,
      targetName: customName?.trim() || bundle.name || "Peer",
      parentPubKeyId: this.identity.pubKeyId,
      canWrite: effectiveWrite,
      canShare: effectiveShare,
      epoch: this.ledger.getEpoch(),
      wrappedCek,
      ts: Date.now(),
      actorPubKeyId: this.identity.pubKeyId,
    });
    await this.appendLedgerOp(op);
    this.room?.broadcast({ kind: "ledger_ops", ops: [op] });
    this.onUiUpdate();
  }

  public async changeMemberPermissions(
    targetPubKeyId: string,
    canWrite: boolean,
    canShare: boolean
  ) {
    if (!this.ledger.canManage(this.identity.pubKeyId, targetPubKeyId) || !this.cekRaw) return;
    const member = this.ledger.getMembers().find((m) => m.pubKeyId === targetPubKeyId);
    if (!member) return;

    const myPerms = this.getMyPermissions();
    const effectiveWrite = canWrite && myPerms.canWrite;
    const effectiveShare = canShare && myPerms.canShare;

    const wrappedCek = await wrapCekForPeer(
      this.identity.ecdhPrivateJwk,
      this.identity.ecdhPublicJwk,
      member.ecdhJwk,
      this.cekRaw
    );
    const op = await signLedgerOp(this.identity.signingPrivateJwk, {
      opId: crypto.randomUUID(),
      seq: this.ledger.getNextSeq(),
      op: "grant",
      targetPubKeyId: member.pubKeyId,
      targetSigningJwk: member.signingJwk,
      targetEcdhJwk: member.ecdhJwk,
      targetName: member.name,
      parentPubKeyId: member.parentPubKeyId,
      canWrite: effectiveWrite,
      canShare: effectiveShare,
      epoch: this.ledger.getEpoch(),
      wrappedCek,
      ts: Date.now(),
      actorPubKeyId: this.identity.pubKeyId,
    });
    await this.appendLedgerOp(op);
    this.room?.broadcast({ kind: "ledger_ops", ops: [op] });
    this.onUiUpdate();
  }

  public async revokeMember(targetPubKeyId: string) {
    if (!this.ledger.canManage(this.identity.pubKeyId, targetPubKeyId)) return;

    const nextEpoch = this.ledger.getEpoch() + 1;
    const revokeOp = await signLedgerOp(this.identity.signingPrivateJwk, {
      opId: crypto.randomUUID(),
      seq: this.ledger.getNextSeq(),
      op: "revoke",
      targetPubKeyId,
      epoch: nextEpoch,
      ts: Date.now(),
      actorPubKeyId: this.identity.pubKeyId,
    });
    await this.appendLedgerOp(revokeOp);

    const freshCek = await generateRawCek();
    this.cekRaw = freshCek;
    this.cekEpoch = nextEpoch;
    if (this.config.ownerPubKeyId === this.identity.pubKeyId) {
      this.config.ownerCekB64 = uint8ToBase64(freshCek);
      await this.onSaveConfig();
    }

    const opsToSend: LedgerOp[] = [revokeOp];
    for (const m of this.ledger.getMembers()) {
      if (m.pubKeyId === this.identity.pubKeyId) continue;
      if (!this.ledger.isAuthorizedReader(m.pubKeyId)) continue;
      const wrappedCek = await wrapCekForPeer(
        this.identity.ecdhPrivateJwk,
        this.identity.ecdhPublicJwk,
        m.ecdhJwk,
        freshCek
      );
      const wrapOp = await signLedgerOp(this.identity.signingPrivateJwk, {
        opId: crypto.randomUUID(),
        seq: this.ledger.getNextSeq(),
        op: "wrap_key",
        targetPubKeyId: m.pubKeyId,
        epoch: nextEpoch,
        wrappedCek,
        ts: Date.now(),
        actorPubKeyId: this.identity.pubKeyId,
      });
      await this.appendLedgerOp(wrapOp);
      opsToSend.push(wrapOp);
    }

    this.room?.broadcast({ kind: "ledger_ops", ops: opsToSend });
    for (const m of this.ledger.getMembers()) {
      if (!this.ledger.isAuthorizedReader(m.pubKeyId)) {
        this.room?.disconnectPubKey(m.pubKeyId);
      }
    }
    this.onUiUpdate();
  }

  private async handleWireMessage(remotePeerId: string, msg: RoomWireMessage) {
    if (msg.kind === "peer_intro") return;

    if (msg.kind === "ledger_ops") {
      const changed = await this.ledger.mergeOps(msg.ops);
      if (changed) {
        for (const op of msg.ops) {
          this.ledgerArray.push([JSON.stringify(op)]);
        }
        const hadCek = this.cekRaw !== null;
        await this.tryUnwrapMyKey();
        if (!hadCek && this.cekRaw) {
          new Notice(`P2P: Unlocked "${this.config.name}" (${this.getMyRoleLabel()})`);
          this.requestAllDocSyncs(remotePeerId);
          this.broadcastAllAwareness(remotePeerId);
          void this.reconcileManifestToDisk(remotePeerId);
        }
        if (!this.ledger.isAuthorizedReader(this.identity.pubKeyId) && this.config.ownerPubKeyId !== this.identity.pubKeyId) {
          this.cekRaw = null;
          new Notice(`P2P: Access to "${this.config.name}" was revoked or not yet granted.`);
        }
        this.onUiUpdate();
      }
      return;
    }

    if (!this.cekRaw) return;

    if (msg.kind === "doc_sync_req") {
      const doc = msg.docId === META_DOC_ID ? this.metaDoc : this.noteDocs.get(msg.docId)?.doc;
      if (!doc) return;
      const sv = base64ToUint8(msg.svB64);
      const diff = Y.encodeStateAsUpdate(doc, sv);
      if (diff.length > 2 && this.ledger.isAuthorizedWriter(this.identity.pubKeyId)) {
        const relPath =
          msg.docId === META_DOC_ID
            ? "Manifest"
            : this.findRelPathByDocId(msg.docId) ?? msg.docId;
        await this.sendDocUpdateOrChunks(msg.docId, relPath, diff, remotePeerId, true);
      }
      return;
    }

    if (msg.kind === "doc_update") {
      await this.applySignedDocCiphertext(
        remotePeerId,
        msg.docId,
        msg.relPath,
        msg.rawBytes,
        msg.epoch,
        msg.ivB64,
        msg.ciphertextB64,
        msg.authorPubKeyId,
        msg.sig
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
      if (!this.ledger.isAuthorizedWriter(this.identity.pubKeyId)) return;
      await this.sendBlobToPeer(remotePeerId, msg.relPath, msg.sha256);
      return;
    }

    if (msg.kind === "blob_chunk") {
      if (!this.ledger.isAuthorizedWriter(msg.authorPubKeyId)) return;
      const signingJwk = this.ledger.getSigningJwk(msg.authorPubKeyId);
      if (!signingJwk) return;

      const sigPayload = `blob:${msg.sha256}:${msg.index}:${msg.totalChunks}:${msg.ivB64}:${msg.ciphertextB64}`;
      const ok = await verifyText(signingJwk, msg.sig, sigPayload);
      if (!ok) return;

      try {
        const plainChunk = await decryptBytes(this.cekRaw, msg.ivB64, msg.ciphertextB64);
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
          id: msg.transferId,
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
          this.pendingBlobReq.delete(msg.relPath);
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

    if (msg.kind === "awareness") {
      const entry = this.noteDocs.get(msg.docId);
      if (!entry) return;
      try {
        const update = await decryptBytes(this.cekRaw, msg.ivB64, msg.ciphertextB64);
        awarenessProtocol.applyAwarenessUpdate(entry.awareness, update, "remote");
      } catch {}
    }
  }

  private async applySignedDocCiphertext(
    _remotePeerId: string,
    docId: string,
    relPath: string,
    rawBytes: number,
    epoch: number,
    ivB64: string,
    ciphertextB64: string,
    authorPubKeyId: string,
    sig: string,
    existingTransferId?: string
  ) {
    if (!this.cekRaw || !this.ledger.isAuthorizedWriter(authorPubKeyId)) return;
    const signingJwk = this.ledger.getSigningJwk(authorPubKeyId);
    if (!signingJwk) return;

    const sigPayload = `${docId}:${epoch}:${ivB64}:${ciphertextB64}`;
    const sigOk = await verifyText(signingJwk, sig, sigPayload);
    if (!sigOk) return;

    try {
      const update = await decryptBytes(this.cekRaw, ivB64, ciphertextB64);
      if (docId === META_DOC_ID) {
        Y.applyUpdate(this.metaDoc, update, "remote");
        await this.reconcileManifestToDisk();
      } else {
        const actualRel = this.findRelPathByDocId(docId) ?? relPath;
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
    if (!this.cekRaw || !this.room) return;
    const entry = this.noteDocs.get(docId);
    if (!entry) return;
    const keys = Array.from(entry.awareness.getStates().keys());
    if (keys.length === 0) return;
    const raw = awarenessProtocol.encodeAwarenessUpdate(entry.awareness, keys);
    void encryptBytes(this.cekRaw, raw).then((enc) => {
      const msg: RoomWireMessage = {
        kind: "awareness",
        docId,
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

  private requestAllDocSyncs(remotePeerId: string) {
    if (!this.cekRaw) return;
    this.room?.sendTo(remotePeerId, {
      kind: "doc_sync_req",
      docId: META_DOC_ID,
      svB64: uint8ToBase64(Y.encodeStateVector(this.metaDoc)),
    });
    for (const [docId, entry] of this.noteDocs.entries()) {
      this.pendingSyncReq.add(docId);
      this.room?.sendTo(remotePeerId, {
        kind: "doc_sync_req",
        docId,
        svB64: uint8ToBase64(Y.encodeStateVector(entry.doc)),
      });
    }
  }

  private requestDocSyncFromPeers(docId: string, specificPeerId?: string) {
    if (!this.cekRaw || !this.room) return;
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
    update: Uint8Array,
    targetPeerId?: string,
    isSyncResponse = false
  ) {
    if (!this.cekRaw || !this.ledger.isAuthorizedWriter(this.identity.pubKeyId)) return;
    const targets = targetPeerId ? [targetPeerId] : this.room?.getOpenPeerIds() ?? [];
    if (targets.length === 0) return;

    const epoch = this.ledger.getEpoch();
    const enc = await encryptBytes(this.cekRaw, update);
    const sigPayload = `${docId}:${epoch}:${enc.ivB64}:${enc.ciphertextB64}`;
    const sig = await signText(this.identity.signingPrivateJwk, sigPayload);
    const rawBytes = update.length;
    const isMeta = docId === META_DOC_ID;
    const targetLabel =
      targets.length === 1
        ? `to ${this.room?.getPeerName(targets[0]) ?? "peer"}`
        : `to ${targets.length} peers`;

    if (enc.ciphertextB64.length <= CHUNK_CHARS) {
      const msg: RoomWireMessage = {
        kind: "doc_update",
        docId,
        relPath,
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
    for (let i = 0; i < totalChunks; i++) {
      const slice = enc.ciphertextB64.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
      const chunkMsg: RoomWireMessage = {
        kind: "doc_chunk",
        transferId,
        docId,
        relPath,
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
  }

  private async sendBlobToPeer(remotePeerId: string, relPath: string, expectedSha: string) {
    if (!this.cekRaw || !this.config.localPath) return;
    const vaultPath = this.resolveVaultPath(relPath);
    const abs = this.app.vault.getAbstractFileByPath(vaultPath);
    if (!(abs instanceof TFile)) return;

    const buf = await this.app.vault.readBinary(abs);
    const bytes = new Uint8Array(buf);
    const digest = await sha256Hex(bytes);
    if (digest !== expectedSha) return;

    const totalChunks = Math.max(1, Math.ceil(bytes.length / BLOB_CHUNK_BYTES));
    const transferId = `ul-blob-${crypto.randomUUID().slice(0, 8)}`;
    const peerLabel = `to ${this.room?.getPeerName(remotePeerId) ?? "peer"}`;

    let sentBytes = 0;
    for (let i = 0; i < totalChunks; i++) {
      const slice = bytes.subarray(i * BLOB_CHUNK_BYTES, (i + 1) * BLOB_CHUNK_BYTES);
      const enc = await encryptBytes(this.cekRaw, slice);
      const sigPayload = `blob:${digest}:${i}:${totalChunks}:${enc.ivB64}:${enc.ciphertextB64}`;
      const sig = await signText(this.identity.signingPrivateJwk, sigPayload);

      this.room?.sendTo(remotePeerId, {
        kind: "blob_chunk",
        transferId,
        relPath,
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
      if (this.ledger.isAuthorizedWriter(this.identity.pubKeyId)) {
        const curRel = this.findRelPathByDocId(docId) ?? relPath;
        void this.sendDocUpdateOrChunks(docId, curRel, update);
      }
    });

    awareness.on(
      "update",
      (
        { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown
      ) => {
        if (origin === "remote" || !this.cekRaw) return;
        const changed = added.concat(updated, removed);
        const raw = awarenessProtocol.encodeAwarenessUpdate(awareness, changed);
        void encryptBytes(this.cekRaw, raw).then((enc) => {
          this.room?.broadcast({
            kind: "awareness",
            docId,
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

  public async getBindingForVaultPath(vaultPath: string): Promise<{
    ytext: Y.Text;
    awareness: awarenessProtocol.Awareness;
    canWrite: boolean;
    roleLabel: string;
  } | null> {
    if (!vaultPath.toLowerCase().endsWith(".md")) return null;
    const relPath = this.resolveRelPath(vaultPath);
    if (relPath === null) return null;
    const meta = this.filesMap.get(relPath);
    if (!meta || meta.deleted || (meta.kind ?? "crdt") !== "crdt") return null;
    const entry = await this.ensureNoteDoc(meta.docId, relPath, true);
    this.broadcastAwarenessForDoc(meta.docId);
    const perms = this.getMyPermissions();
    return {
      ytext: entry.doc.getText("content"),
      awareness: entry.awareness,
      canWrite: perms.canWrite,
      roleLabel: this.getMyRoleLabel(),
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

    for (const [relPath, meta] of this.filesMap.entries()) {
      const vaultPath = this.resolveVaultPath(relPath);
      if (meta.deleted) {
        const existing = this.app.vault.getAbstractFileByPath(vaultPath);
        if (existing instanceof TFile) {
          // If this docId was moved to a new non-deleted path, rename directly instead of trashing!
          const movedToRel = this.findRelPathByDocId(meta.docId);
          if (movedToRel && movedToRel !== relPath) {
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
          await this.moveToSafeTrash(existing, relPath);
        }
        continue;
      }

      const kind = meta.kind ?? "crdt";
      if (kind === "crdt") {
        const existedBefore = this.noteDocs.has(meta.docId);
        const entry = await this.ensureNoteDoc(meta.docId, relPath, true);
        const localText = entry.doc.getText("content").toString();

        if (!existedBefore || specificPeerId || ((meta.size ?? 0) > 0 && localText.length === 0)) {
          this.requestDocSyncFromPeers(meta.docId, specificPeerId);
        }

        if (localText.length > 0 || (meta.size ?? 0) === 0) {
          await this.flushDocToDiskIfMounted(relPath, entry.doc);
        }
      } else if (kind === "blob" && meta.sha256) {
        const existing = this.app.vault.getAbstractFileByPath(vaultPath);
        let needsDownload = true;
        if (existing instanceof TFile) {
          const buf = await this.app.vault.readBinary(existing);
          const localSha = await sha256Hex(new Uint8Array(buf));
          if (localSha === meta.sha256) {
            this.lastSyncedBlobSha.set(vaultPath, localSha);
            needsDownload = false;
          }
        }
        if (needsDownload && !this.pendingBlobReq.has(relPath) && this.room && this.cekRaw) {
          const peers = specificPeerId ? [specificPeerId] : this.room.getOpenPeerIds();
          if (peers.length > 0) {
            this.pendingBlobReq.add(relPath);
            this.room.sendTo(peers[0], {
              kind: "blob_req",
              relPath,
              sha256: meta.sha256,
            });
          }
        }
      }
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
    if (!this.ledger.isAuthorizedWriter(this.identity.pubKeyId)) return;

    const relPath = this.resolveRelPath(file.path);
    if (relPath === null) return;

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
    if (!this.ledger.isAuthorizedWriter(this.identity.pubKeyId)) return;
    const relPath = this.resolveRelPath(filePath);
    if (relPath === null) return;
    const meta = this.filesMap.get(relPath);
    if (meta && !meta.deleted) {
      this.filesMap.set(relPath, { ...meta, deleted: true, updatedAt: Date.now() });
    }
  }

  public async handleLocalFileRename(file: TFile, oldPath: string) {
    if (this.writingPaths.has(file.path) || this.writingPaths.has(oldPath)) return;
    if (!this.ledger.isAuthorizedWriter(this.identity.pubKeyId)) return;

    const oldRel = this.resolveRelPath(oldPath);
    const newRel = this.resolveRelPath(file.path);

    if (oldRel !== null && newRel !== null) {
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
