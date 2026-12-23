import type { LedgerOp, StoredIdentity } from "./types";

type SignalPayload =
  | { type: "hello"; from: string }
  | { type: "offer"; from: string; to: string; sdp: RTCSessionDescriptionInit }
  | { type: "answer"; from: string; to: string; sdp: RTCSessionDescriptionInit }
  | { type: "ice"; from: string; to: string; candidate: RTCIceCandidateInit };

export type RoomWireMessage =
  | {
      kind: "peer_intro";
      pubKeyId: string;
      name: string;
    }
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

export class WebRTCRoom {
  public readonly peerId = crypto.randomUUID();
  private ws: WebSocket | null = null;
  private peers = new Map<
    string,
    { pc: RTCPeerConnection; dc?: RTCDataChannel; bulkDc?: RTCDataChannel; pubKeyId?: string; name?: string }
  >();
  private destroyed = false;
  private reconnectTimer: number | null = null;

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
  }

  private connectSignaling() {
    if (this.destroyed) return;
    const cleanUrl = this.signalingUrl.replace(/\/+$/, "");
    try {
      this.ws = new WebSocket(`${cleanUrl}/room/${encodeURIComponent(this.roomId)}`);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.ws.onopen = () => {
      this.sendSignal({ type: "hello", from: this.peerId });
    };

    this.ws.onmessage = async (event) => {
      if (typeof event.data !== "string") return;
      let msg: SignalPayload;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.from === this.peerId) return;
      if ("to" in msg && msg.to !== this.peerId) return;

      if (msg.type === "hello") {
        this.sendSignal({ type: "hello", from: this.peerId });
        if (this.peerId > msg.from && !this.peers.has(msg.from)) {
          await this.createPeer(msg.from, true);
        }
      } else if (msg.type === "offer") {
        const peer = await this.createPeer(msg.from, false);
        await peer.pc.setRemoteDescription(msg.sdp);
        const answer = await peer.pc.createAnswer();
        await peer.pc.setLocalDescription(answer);
        this.sendSignal({ type: "answer", from: this.peerId, to: msg.from, sdp: answer });
      } else if (msg.type === "answer") {
        const peer = this.peers.get(msg.from);
        if (peer && peer.pc.signalingState === "have-local-offer") {
          await peer.pc.setRemoteDescription(msg.sdp);
        }
      } else if (msg.type === "ice") {
        const peer = this.peers.get(msg.from);
        if (peer) {
          await peer.pc.addIceCandidate(msg.candidate).catch(() => {});
        }
      }
    };

    this.ws.onclose = () => {
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer !== null) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connectSignaling();
    }, 4000);
  }

  private sendSignal(payload: SignalPayload) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private async createPeer(remoteId: string, initiator: boolean) {
    const existing = this.peers.get(remoteId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
    });
    const entry: { pc: RTCPeerConnection; dc?: RTCDataChannel; bulkDc?: RTCDataChannel; pubKeyId?: string; name?: string } = {
      pc,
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
        if (!isBulk) {
          this.notifyCount();
          this.callbacks.onPeerOpen(remoteId, dc);
        }
      };
      dc.onmessage = (e) => {
        if (typeof e.data !== "string") return;
        try {
          const parsed = JSON.parse(e.data) as RoomWireMessage;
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
      this.sendSignal({ type: "offer", from: this.peerId, to: remoteId, sdp: offer });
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

  public sendTo(remotePeerId: string, msg: RoomWireMessage) {
    const entry = this.peers.get(remotePeerId);
    if (!entry) return;
    const isBulk = msg.kind === "doc_chunk" || msg.kind === "blob_chunk" || msg.kind === "blob_req";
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

  public destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const id of Array.from(this.peers.keys())) {
      this.removePeer(id);
    }
    this.ws?.close();
  }
}
