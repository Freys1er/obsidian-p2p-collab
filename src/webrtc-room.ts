import type { LedgerOp, StoredIdentity } from "./types";

type SignalPayload =
  | { type: "hello"; from: string; nonce?: string; reply?: boolean }
  | { type: "offer"; from: string; to: string; nonce?: string; sdp: RTCSessionDescriptionInit }
  | { type: "answer"; from: string; to: string; nonce?: string; sdp: RTCSessionDescriptionInit }
  | { type: "ice"; from: string; to: string; candidate: RTCIceCandidateInit };

export type RoomWireMessage =
  | {
      kind: "peer_intro";
      pubKeyId: string;
      name: string;
    }
  | { kind: "ping" }
  | { kind: "pong" }
  | { kind: "ledger_ops"; ops: LedgerOp[] }
  | {
      kind: "doc_sync_req";
      docId: string;
      svB64: string;
    }
  | {
      kind: "doc_update";
      docId: string;
      relPath: string;
      scopePath: string;
      rawBytes: number;
      epoch: number;
      ivB64: string;
      ciphertextB64: string;
      authorPubKeyId: string;
      sig: string;
    }
  | {
      kind: "doc_chunk";
      transferId: string;
      docId: string;
      relPath: string;
      scopePath: string;
      rawBytes: number;
      epoch: number;
      ivB64: string;
      index: number;
      totalChunks: number;
      chunkData: string;
      authorPubKeyId: string;
      sig: string;
    }
  | {
      kind: "blob_req";
      relPath: string;
      sha256: string;
    }
  | {
      kind: "blob_chunk";
      transferId: string;
      relPath: string;
      scopePath: string;
      sha256: string;
      totalBytes: number;
      index: number;
      totalChunks: number;
      ivB64: string;
      ciphertextB64: string;
      authorPubKeyId: string;
      sig: string;
    }
  | {
      kind: "awareness";
      docId: string;
      scopePath: string;
      ivB64: string;
      ciphertextB64: string;
    }
  | {
      kind: "mouse";
      docId: string;
      scopePath: string;
      ivB64: string;
      ciphertextB64: string;
      fromPubKeyId: string;
    };

interface PeerEntry {
  pc: RTCPeerConnection;
  dc?: RTCDataChannel;
  bulkDc?: RTCDataChannel;
  pubKeyId?: string;
  name?: string;
  nonce?: string;
  lastSeen: number;
  pendingIce: RTCIceCandidateInit[];
}

export class WebRTCRoom {
  public readonly peerId = crypto.randomUUID();
  private sessionNonce = crypto.randomUUID().slice(0, 8);
  private ws: WebSocket | null = null;
  private signalState: "connecting" | "open" | "closed" = "connecting";
  private peers = new Map<string, PeerEntry>();
  private destroyed = false;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;

  constructor(
    private signalingUrl: string,
    private roomId: string,
    private _identity: StoredIdentity,
    private callbacks: {
      onPeerOpen: (remotePeerId: string, dc: RTCDataChannel) => void;
      onMessage: (remotePeerId: string, msg: RoomWireMessage) => void;
      onPeersChanged: (count: number) => void;
    }
  ) {
    this.connectSignaling();
    this.heartbeatTimer = window.setInterval(() => this.runHeartbeat(), 5000);
    document.addEventListener("visibilitychange", this.onWake);
    window.addEventListener("online", this.onWake);
  }

  public getSignalState(): "connecting" | "open" | "closed" {
    return this.signalState;
  }

  private connectSignaling() {
    if (this.destroyed) return;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const cleanUrl = this.signalingUrl.replace(/\/+$/, "");
    let ws: WebSocket;
    try {
      this.signalState = "connecting";
      ws = new WebSocket(`${cleanUrl}/room/${encodeURIComponent(this.roomId)}`);
    } catch {
      this.signalState = "closed";
      this.scheduleReconnect();
      this.notifyCount();
      return;
    }

    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || this.destroyed) return;
      this.signalState = "open";
      this.notifyCount();
      this.sendSignal({
        type: "hello",
        from: this.peerId,
        nonce: this.sessionNonce,
        reply: false,
      });
    };

    ws.onmessage = async (event) => {
      if (this.ws !== ws || typeof event.data !== "string") return;
      let msg: SignalPayload;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.from === this.peerId) return;
      if ("to" in msg && msg.to !== this.peerId) return;

      if (msg.type === "hello") {
        let existing = this.peers.get(msg.from);
        if (existing) {
          const nonceChanged = Boolean(msg.nonce && existing.nonce && existing.nonce !== msg.nonce);
          const deadState = ["failed", "closed", "disconnected"].includes(existing.pc.connectionState);
          if (nonceChanged || deadState) {
            this.removePeer(msg.from);
            existing = undefined;
          }
        }
        if (!msg.reply) {
          this.sendSignal({
            type: "hello",
            from: this.peerId,
            nonce: this.sessionNonce,
            reply: true,
          });
        }
        if (this.peerId > msg.from && !this.peers.has(msg.from)) {
          const created = await this.createPeer(msg.from, true);
          if (msg.nonce) created.nonce = msg.nonce;
        } else if (existing && msg.nonce) {
          existing.nonce = msg.nonce;
        }
      } else if (msg.type === "offer") {
        const existing = this.peers.get(msg.from);
        if (existing && (existing.pc.signalingState !== "stable" || (msg.nonce && existing.nonce && existing.nonce !== msg.nonce))) {
          this.removePeer(msg.from);
        }
        const peer = await this.createPeer(msg.from, false);
        if (msg.nonce) peer.nonce = msg.nonce;
        try {
          await peer.pc.setRemoteDescription(msg.sdp);
          await this.flushPendingIce(peer);
          const answer = await peer.pc.createAnswer();
          await peer.pc.setLocalDescription(answer);
          this.sendSignal({
            type: "answer",
            from: this.peerId,
            to: msg.from,
            nonce: this.sessionNonce,
            sdp: answer,
          });
        } catch {
          this.removePeer(msg.from);
        }
      } else if (msg.type === "answer") {
        const peer = this.peers.get(msg.from);
        if (peer && peer.pc.signalingState === "have-local-offer") {
          try {
            await peer.pc.setRemoteDescription(msg.sdp);
            await this.flushPendingIce(peer);
          } catch {
            this.removePeer(msg.from);
          }
        }
      } else if (msg.type === "ice") {
        const peer = this.peers.get(msg.from);
        if (!peer) return;
        if (peer.pc.remoteDescription) {
          await peer.pc.addIceCandidate(msg.candidate).catch(() => {});
        } else {
          peer.pendingIce.push(msg.candidate);
        }
      }
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.signalState = "closed";
      this.notifyCount();
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.signalState = "closed";
      this.notifyCount();
      this.scheduleReconnect();
    };
  }

  private async flushPendingIce(peer: PeerEntry) {
    while (peer.pendingIce.length > 0 && peer.pc.remoteDescription) {
      const cand = peer.pendingIce.shift()!;
      await peer.pc.addIceCandidate(cand).catch(() => {});
    }
  }

  private scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer !== null) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connectSignaling();
    }, 3500);
  }

  private sendSignal(payload: SignalPayload) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private async createPeer(remoteId: string, initiator: boolean): Promise<PeerEntry> {
    const existing = this.peers.get(remoteId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({
      iceServers: [
        { urls: "stun:stun.cloudflare.com:3478" },
        { urls: "stun:stun.l.google.com:19302" },
      ],
    });
    const entry: PeerEntry = {
      pc,
      lastSeen: Date.now(),
      pendingIce: [],
    };
    this.peers.set(remoteId, entry);

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.sendSignal({
          type: "ice",
          from: this.peerId,
          to: remoteId,
          candidate: e.candidate.toJSON(),
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (["failed", "closed", "disconnected"].includes(pc.connectionState)) {
        this.removePeer(remoteId);
      }
    };

    const setupChannel = (dc: RTCDataChannel, isBulk = false) => {
      if (isBulk) entry.bulkDc = dc;
      else entry.dc = dc;

      dc.onopen = () => {
        entry.lastSeen = Date.now();
        if (!isBulk) {
          this.notifyCount();
          this.callbacks.onPeerOpen(remoteId, dc);
        }
      };

      dc.onmessage = (e) => {
        if (typeof e.data !== "string") return;
        entry.lastSeen = Date.now();
        try {
          const parsed = JSON.parse(e.data) as RoomWireMessage;
          if (parsed.kind === "ping") {
            if (dc.readyState === "open") dc.send(JSON.stringify({ kind: "pong" }));
            return;
          }
          if (parsed.kind === "pong") return;
          if (parsed.kind === "peer_intro") {
            entry.pubKeyId = parsed.pubKeyId;
            entry.name = parsed.name;
          }
          this.callbacks.onMessage(remoteId, parsed);
        } catch {}
      };

      dc.onclose = () => {
        if (!isBulk) this.removePeer(remoteId);
      };
    };

    if (initiator) {
      const dc = pc.createDataChannel("p2p-share", { ordered: true });
      const bulkDc = pc.createDataChannel("p2p-bulk", { ordered: true });
      setupChannel(dc, false);
      setupChannel(bulkDc, true);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.sendSignal({
        type: "offer",
        from: this.peerId,
        to: remoteId,
        nonce: this.sessionNonce,
        sdp: offer,
      });
    } else {
      pc.ondatachannel = (e) => setupChannel(e.channel, e.channel.label === "p2p-bulk");
    }

    return entry;
  }

  public getPeerName(remotePeerId: string): string {
    return this.peers.get(remotePeerId)?.name || "peer";
  }

  public getPeerPubKeyId(remotePeerId: string): string | undefined {
    return this.peers.get(remotePeerId)?.pubKeyId;
  }

  public getOpenPeerIds(): string[] {
    const out: string[] = [];
    for (const [id, entry] of this.peers.entries()) {
      if (entry.dc?.readyState === "open") out.push(id);
    }
    return out;
  }

  public async waitForLowBuffer(remotePeerId: string, isBulk: boolean, maxBytes = 49152) {
    const entry = this.peers.get(remotePeerId);
    const ch = isBulk && entry?.bulkDc?.readyState === "open" ? entry.bulkDc : entry?.dc;
    if (!ch || ch.readyState !== "open") return;
    let tries = 0;
    while (ch.readyState === "open" && ch.bufferedAmount > maxBytes && tries < 100 && !this.destroyed) {
      tries++;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  public sendTo(remotePeerId: string, msg: RoomWireMessage) {
    const entry = this.peers.get(remotePeerId);
    if (!entry) return;
    const isBulk = msg.kind === "blob_chunk" || msg.kind === "blob_req";
    const ch = isBulk && entry.bulkDc?.readyState === "open" ? entry.bulkDc : entry.dc;
    if (ch?.readyState === "open") {
      ch.send(JSON.stringify(msg));
    }
  }

  public broadcast(msg: RoomWireMessage) {
    const raw = JSON.stringify(msg);
    for (const entry of this.peers.values()) {
      if (entry.dc?.readyState === "open") {
        entry.dc.send(raw);
      }
    }
  }

  public disconnectPubKey(pubKeyId: string) {
    for (const [remoteId, entry] of this.peers.entries()) {
      if (entry.pubKeyId === pubKeyId) {
        this.removePeer(remoteId);
      }
    }
  }

  public getOpenPeerCount(): number {
    let count = 0;
    for (const p of this.peers.values()) {
      if (p.dc?.readyState === "open") count++;
    }
    return count;
  }

  private removePeer(remoteId: string) {
    const entry = this.peers.get(remoteId);
    if (!entry) return;
    entry.bulkDc?.close();
    entry.dc?.close();
    entry.pc.close();
    this.peers.delete(remoteId);
    this.notifyCount();
  }

  private notifyCount() {
    this.callbacks.onPeersChanged(this.getOpenPeerCount());
  }

  private onWake = () => {
    if (this.destroyed) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      const old = this.ws;
      this.ws = null;
      old?.close();
      this.connectSignaling();
    } else {
      this.sendSignal({
        type: "hello",
        from: this.peerId,
        nonce: this.sessionNonce,
        reply: false,
      });
    }
  };

  private runHeartbeat() {
    if (this.destroyed) return;
    const now = Date.now();
    for (const [id, entry] of this.peers.entries()) {
      if (entry.dc?.readyState === "open") {
        if (now - entry.lastSeen > 20000) {
          this.removePeer(id);
          continue;
        }
        try {
          entry.dc.send(JSON.stringify({ kind: "ping" }));
        } catch {}
      } else if (now - entry.lastSeen > 20000) {
        this.removePeer(id);
      }
    }
  }

  public forceReconnect() {
    if (this.destroyed) return;
    this.sessionNonce = crypto.randomUUID().slice(0, 8);
    for (const id of Array.from(this.peers.keys())) {
      this.removePeer(id);
    }
    const old = this.ws;
    this.ws = null;
    old?.close();
    this.connectSignaling();
  }

  public destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    document.removeEventListener("visibilitychange", this.onWake);
    window.removeEventListener("online", this.onWake);
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const id of Array.from(this.peers.keys())) {
      this.removePeer(id);
    }
    const old = this.ws;
    this.ws = null;
    old?.close();
  }
}
