import { SignalTransport } from "./signal-transport";
import type { LedgerOp, SignalingConfig, StoredIdentity } from "./types";

type SignalPayload =
  | { type: "hello"; from: string; nonce?: string; reply?: boolean; _sigId?: string }
  | { type: "offer"; from: string; to: string; nonce?: string; sdp: RTCSessionDescriptionInit; _sigId?: string }
  | { type: "answer"; from: string; to: string; nonce?: string; sdp: RTCSessionDescriptionInit; _sigId?: string }
  | { type: "ice"; from: string; to: string; candidate: RTCIceCandidateInit; _sigId?: string };

export type RoomWireMessage =
  | { kind: "peer_intro"; pubKeyId: string; name: string }
  | { kind: "ping" }
  | { kind: "pong" }
  | { kind: "peer_announce"; peerId: string; nonce?: string }
  | { kind: "relay_signal"; from: string; to: string; payload: SignalPayload }
  | { kind: "ledger_ops"; ops: LedgerOp[] }
  | { kind: "doc_sync_req"; docId: string; svB64: string }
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
      hop?: number;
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
  | { kind: "blob_req"; relPath: string; sha256: string }
  | { kind: "blob_missing"; relPath: string; sha256: string }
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
  | { kind: "awareness"; docId: string; scopePath: string; ivB64: string; ciphertextB64: string; hop?: number }
  | {
      kind: "mouse";
      docId: string;
      scopePath: string;
      ivB64: string;
      ciphertextB64: string;
      fromPubKeyId: string;
      hop?: number;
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
  ctrlQueue: string[];
  bulkQueue: string[];
  ctrlDraining: boolean;
  bulkDraining: boolean;
  restartedIce: boolean;
  connPath?: string;
}

const FALLBACK_STUN_SERVERS: RTCIceServer[] = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:443"] },
  { urls: ["stun:stun.l.google.com:19302"] },
];

const DEFAULT_TURN_ENDPOINT =
  "https://obsidian-p2p-signaling.freyster-dev.workers.dev/turn-credentials";

let cachedIceServers: RTCIceServer[] | null = null;
let cachedIceExpiresAt = 0;
let cachedHasTurn = false;
let iceFetchInFlight: Promise<RTCIceServer[]> | null = null;

function iceListHasTurn(servers: RTCIceServer[]): boolean {
  return servers.some((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some((u) => u.startsWith("turn:") || u.startsWith("turns:"));
  });
}

async function fetchIceServers(cfWsUrl?: string): Promise<RTCIceServer[]> {
  if (cachedIceServers && Date.now() < cachedIceExpiresAt) {
    return cachedIceServers;
  }
  if (iceFetchInFlight) return iceFetchInFlight;

  const endpoint = cfWsUrl
    ? `${cfWsUrl.replace(/^ws(s?):\/\//, "http$1://").replace(/\/+$/, "")}/turn-credentials`
    : DEFAULT_TURN_ENDPOINT;

  iceFetchInFlight = (async () => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(endpoint, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { iceServers?: RTCIceServer[] | RTCIceServer };
      const rawList = Array.isArray(json.iceServers)
        ? json.iceServers
        : json.iceServers
        ? [json.iceServers]
        : [];
      if (rawList.length > 0) {
        const merged = [...rawList, ...FALLBACK_STUN_SERVERS];
        cachedIceServers = merged;
        cachedHasTurn = iceListHasTurn(rawList);
        cachedIceExpiresAt = Date.now() + (cachedHasTurn ? 12 * 3600 * 1000 : 5 * 60 * 1000);
        return merged;
      }
    } catch {
      // Fall back to STUN
    } finally {
      window.clearTimeout(timer);
      iceFetchInFlight = null;
    }
    cachedIceServers = FALLBACK_STUN_SERVERS;
    cachedHasTurn = false;
    cachedIceExpiresAt = Date.now() + 60 * 1000;
    return FALLBACK_STUN_SERVERS;
  })();

  return iceFetchInFlight;
}

export class WebRTCRoom {
  public readonly peerId = crypto.randomUUID();
  private sessionNonce = crypto.randomUUID().slice(0, 8);
  private signal: SignalTransport;
  private peers = new Map<string, PeerEntry>();
  private peerRelayVia = new Map<string, string>();
  private seenSigIds = new Set<string>();
  private seenSigOrder: string[] = [];
  private destroyed = false;
  private heartbeatTimer: number | null = null;
  private lastIceNote = "";
  private iceServers: RTCIceServer[] = cachedIceServers ?? FALLBACK_STUN_SERVERS;
  private iceReady: Promise<RTCIceServer[]>;

  constructor(
    private getSignalConfig: () => SignalingConfig,
    roomId: string,
    private _identity: StoredIdentity,
    private callbacks: {
      onPeerOpen: (remotePeerId: string, dc: RTCDataChannel) => void;
      onMessage: (remotePeerId: string, msg: RoomWireMessage) => void;
      onPeersChanged: (count: number) => void;
    }
  ) {
    this.iceReady = fetchIceServers(getSignalConfig().cfUrl).then((servers) => {
      this.iceServers = servers;
      this.notifyCount();
      return servers;
    });

    this.signal = new SignalTransport(getSignalConfig, roomId, {
      onAnyOpen: () => {
        this.sendSignal({
          type: "hello",
          from: this.peerId,
          nonce: this.sessionNonce,
          reply: false,
        });
      },
      onMessage: (raw) => {
        void this.handleSignal(raw as unknown as SignalPayload);
      },
      onStateChange: () => {
        this.notifyCount();
      },
    });

    this.heartbeatTimer = window.setInterval(() => { this.runHeartbeat(); void this.refreshConnPaths(); }, 5000);
    document.addEventListener("visibilitychange", this.onWake);
    window.addEventListener("online", this.onWake);
    const navConn = (navigator as unknown as { connection?: EventTarget }).connection;
    navConn?.addEventListener?.("change", this.onWake);
  }

  public getSignalStatusLabel(): string {
    return this.signal.getStatusLabel();
  }

  private async refreshConnPaths() {
    let changed = false;
    for (const entry of this.peers.values()) {
      if (entry.dc?.readyState !== "open") continue;
      try {
        const stats = (await entry.pc.getStats()) as unknown as Map<string, any>;
        let pair: any;
        stats.forEach((r: any) => {
          if (r.type === "transport" && r.selectedCandidatePairId) {
            pair = stats.get(r.selectedCandidatePairId);
          }
        });
        if (!pair) {
          stats.forEach((r: any) => {
            if (r.type === "candidate-pair" && r.state === "succeeded" && r.nominated) {
              pair = r;
            }
          });
        }
        if (pair) {
          const loc = stats.get(pair.localCandidateId) as any;
          const rem = stats.get(pair.remoteCandidateId) as any;
          const lt = loc?.candidateType || "?";
          const rt = rem?.candidateType || "?";
          const label =
            lt === "relay" || rt === "relay"
              ? `TURN(${loc?.relayProtocol || loc?.protocol || "relay"})`
              : lt === "srflx" || rt === "srflx" || lt === "prflx" || rt === "prflx"
              ? "STUN"
              : "Direct";
          if (entry.connPath !== label) {
            entry.connPath = label;
            changed = true;
          }
        }
      } catch {}
    }
    if (changed) this.notifyCount();
  }

  public getDiagnostics(): string {
    const iceStates = Array.from(this.peers.values()).map((p) => p.connPath ? `${p.name || "peer"}:${p.connPath}` : p.pc.iceConnectionState);
    const iceText =
      iceStates.length > 0
        ? `ICE:${iceStates.join(",")}`
        : this.lastIceNote
        ? `ICE:${this.lastIceNote}`
        : "ICE:idle";
    const turnTag = cachedHasTurn ? "TURN:ok" : "TURN:stun";
    return `${this.signal.getDiagnostics()} · ${turnTag} · ${iceText}`;
  }

  private markSeenSig(sigId?: string): boolean {
    if (!sigId) return true;
    if (this.seenSigIds.has(sigId)) return false;
    this.seenSigIds.add(sigId);
    this.seenSigOrder.push(sigId);
    if (this.seenSigOrder.length > 800) {
      const old = this.seenSigOrder.shift()!;
      this.seenSigIds.delete(old);
    }
    return true;
  }

  private sendSignal(payload: SignalPayload) {
    const stamped: SignalPayload = {
      ...payload,
      _sigId: payload._sigId || crypto.randomUUID().slice(0, 12),
    };
    this.markSeenSig(stamped._sigId);
    this.signal.send(stamped as unknown as Record<string, unknown>);
    if ("to" in stamped) {
      const via = this.peerRelayVia.get(stamped.to);
      if (via && this.peers.get(via)?.dc?.readyState === "open") {
        this.sendTo(via, {
          kind: "relay_signal",
          from: this.peerId,
          to: stamped.to,
          payload: stamped,
        });
      }
    }
  }

  private async handleSignal(msg: SignalPayload) {
    if (!msg || !msg.type || msg.from === this.peerId) return;
    if ("to" in msg && msg.to !== this.peerId) return;
    if (!this.markSeenSig(msg._sigId)) return;

    if (msg.type === "hello") {
      let existing = this.peers.get(msg.from);
      if (existing) {
        const nonceChanged = Boolean(msg.nonce && existing.nonce && existing.nonce !== msg.nonce);
        const deadState = ["failed", "closed"].includes(existing.pc.connectionState);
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
      let existing = this.peers.get(msg.from);
      if (existing) {
        const nonceChanged = Boolean(msg.nonce && existing.nonce && existing.nonce !== msg.nonce);
        const deadState = ["failed", "closed"].includes(existing.pc.connectionState);
        const glareWeYield =
          existing.pc.signalingState === "have-local-offer" && this.peerId < msg.from;
        if (nonceChanged || deadState || glareWeYield) {
          this.removePeer(msg.from);
          existing = undefined;
        } else if (existing.pc.signalingState !== "stable") {
          return;
        }
      }
      const peer = existing || (await this.createPeer(msg.from, false));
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
      } catch (err) {
        this.lastIceNote = err instanceof Error ? err.message.slice(0, 20) : "offer-err";
        this.removePeer(msg.from);
      }
    } else if (msg.type === "answer") {
      const peer = this.peers.get(msg.from);
      if (peer && peer.pc.signalingState === "have-local-offer") {
        try {
          await peer.pc.setRemoteDescription(msg.sdp);
          await this.flushPendingIce(peer);
        } catch (err) {
          this.lastIceNote = err instanceof Error ? err.message.slice(0, 20) : "ans-err";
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
  }

  private async flushPendingIce(peer: PeerEntry) {
    while (peer.pendingIce.length > 0 && peer.pc.remoteDescription) {
      const cand = peer.pendingIce.shift()!;
      await peer.pc.addIceCandidate(cand).catch(() => {});
    }
  }

  private async createPeer(remoteId: string, initiator: boolean): Promise<PeerEntry> {
    if (!cachedIceServers) {
      this.iceServers = await this.iceReady;
    }
    const existing = this.peers.get(remoteId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 2,
    });
    const entry: PeerEntry = {
      pc,
      lastSeen: Date.now(),
      pendingIce: [],
      ctrlQueue: [],
      bulkQueue: [],
      ctrlDraining: false,
      bulkDraining: false,
      restartedIce: false,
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

    pc.oniceconnectionstatechange = () => {
      this.lastIceNote = pc.iceConnectionState;
      this.notifyCount();
      if (pc.iceConnectionState === "failed" && initiator && !entry.restartedIce) {
        entry.restartedIce = true;
        void (async () => {
          try {
            const offer = await pc.createOffer({ iceRestart: true });
            await pc.setLocalDescription(offer);
            this.sendSignal({
              type: "offer",
              from: this.peerId,
              to: remoteId,
              nonce: this.sessionNonce,
              sdp: offer,
            });
          } catch {}
        })();
      }
    };

    pc.onconnectionstatechange = () => {
      if (["failed", "closed"].includes(pc.connectionState)) {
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
          for (const [otherId, otherEntry] of this.peers.entries()) {
            if (otherId !== remoteId && otherEntry.dc?.readyState === "open") {
              this.sendTo(remoteId, { kind: "peer_announce", peerId: otherId, nonce: otherEntry.nonce });
              this.sendTo(otherId, { kind: "peer_announce", peerId: remoteId, nonce: entry.nonce });
            }
          }
          this.callbacks.onPeerOpen(remoteId, dc);
          window.setTimeout(() => void this.refreshConnPaths(), 1200);
        }
      };

      dc.onmessage = (e) => {
        if (typeof e.data !== "string") return;
        entry.lastSeen = Date.now();
        try {
          const parsed = JSON.parse(e.data) as RoomWireMessage;
          if (parsed.kind === "ping") {
            if (dc.readyState === "open") this.enqueueRaw(entry, JSON.stringify({ kind: "pong" }), false, true);
            return;
          }
          if (parsed.kind === "pong") return;
          if (parsed.kind === "peer_announce") {
            if (parsed.peerId !== this.peerId) {
              this.peerRelayVia.set(parsed.peerId, remoteId);
              const existingTarget = this.peers.get(parsed.peerId);
              if (!existingTarget || existingTarget.dc?.readyState !== "open") {
                void this.handleSignal({
                  type: "hello",
                  from: parsed.peerId,
                  nonce: parsed.nonce,
                  reply: false,
                });
              }
            }
            return;
          }
          if (parsed.kind === "relay_signal") {
            if (parsed.to === this.peerId) {
              this.peerRelayVia.set(parsed.from, remoteId);
              void this.handleSignal(parsed.payload);
            } else if (this.peers.get(parsed.to)?.dc?.readyState === "open") {
              this.sendTo(parsed.to, parsed);
            }
            return;
          }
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

  private enqueueRaw(entry: PeerEntry, raw: string, isBulk: boolean, droppable = false) {
    const ch = isBulk && entry.bulkDc?.readyState === "open" ? entry.bulkDc : entry.dc;
    if (!ch || ch.readyState !== "open") return;
    if (droppable && ch.bufferedAmount > 65536) return;

    const queue = isBulk ? entry.bulkQueue : entry.ctrlQueue;
    queue.push(raw);
    void this.drainQueue(entry, isBulk);
  }

  private async drainQueue(entry: PeerEntry, isBulk: boolean) {
    if (isBulk ? entry.bulkDraining : entry.ctrlDraining) return;
    if (isBulk) entry.bulkDraining = true;
    else entry.ctrlDraining = true;

    const queue = isBulk ? entry.bulkQueue : entry.ctrlQueue;
    try {
      while (queue.length > 0 && !this.destroyed) {
        const ch = isBulk && entry.bulkDc?.readyState === "open" ? entry.bulkDc : entry.dc;
        if (!ch || ch.readyState !== "open") {
          queue.length = 0;
          break;
        }
        if (ch.bufferedAmount > 131072) {
          await new Promise((r) => setTimeout(r, 20));
          continue;
        }
        const item = queue[0];
        try {
          ch.send(item);
          queue.shift();
        } catch {
          await new Promise((r) => setTimeout(r, 30));
        }
      }
    } finally {
      if (isBulk) entry.bulkDraining = false;
      else entry.ctrlDraining = false;
    }
  }

  public sendTo(remotePeerId: string, msg: RoomWireMessage) {
    const entry = this.peers.get(remotePeerId);
    if (!entry) return;
    const isBulk = msg.kind === "blob_chunk" || msg.kind === "blob_req";
    const droppable = msg.kind === "mouse" || msg.kind === "ping" || msg.kind === "pong";
    this.enqueueRaw(entry, JSON.stringify(msg), isBulk, droppable);
  }

  public broadcast(msg: RoomWireMessage) {
    const raw = JSON.stringify(msg);
    const droppable = msg.kind === "mouse" || msg.kind === "ping" || msg.kind === "pong";
    for (const entry of this.peers.values()) {
      this.enqueueRaw(entry, raw, false, droppable);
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
    entry.ctrlQueue.length = 0;
    entry.bulkQueue.length = 0;
    entry.bulkDc?.close();
    entry.dc?.close();
    entry.pc.close();
    this.peers.delete(remoteId);
    this.peerRelayVia.delete(remoteId);
    for (const [k, v] of this.peerRelayVia.entries()) {
      if (v === remoteId) this.peerRelayVia.delete(k);
    }
    this.notifyCount();
  }

  private notifyCount() {
    this.callbacks.onPeersChanged(this.getOpenPeerCount());
  }

  private onWake = () => {
    if (this.destroyed) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (!this.signal.isAnyOpen()) {
      this.signal.reconnectNow();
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
        this.enqueueRaw(entry, JSON.stringify({ kind: "ping" }), false, true);
      } else if (now - entry.lastSeen > 25000) {
        this.removePeer(id);
      }
    }
  }

  public forceReconnect() {
    if (this.destroyed) return;
    cachedIceExpiresAt = 0;
    this.iceReady = fetchIceServers(this.getSignalConfig().cfUrl).then((servers) => {
      this.iceServers = servers;
      this.notifyCount();
      return servers;
    });
    this.sessionNonce = crypto.randomUUID().slice(0, 8);
    this.lastIceNote = "reconnecting";
    for (const id of Array.from(this.peers.keys())) {
      this.removePeer(id);
    }
    this.signal.reconnectNow();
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
    const navConn = (navigator as unknown as { connection?: EventTarget }).connection;
    navConn?.removeEventListener?.("change", this.onWake);
    for (const id of Array.from(this.peers.keys())) {
      this.removePeer(id);
    }
    this.signal.destroy();
  }
}
