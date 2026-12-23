import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as awarenessProtocol from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

type SignalPayload =
  | { type: "hello"; from: string }
  | { type: "offer"; from: string; to: string; sdp: RTCSessionDescriptionInit }
  | { type: "answer"; from: string; to: string; sdp: RTCSessionDescriptionInit }
  | { type: "ice"; from: string; to: string; candidate: RTCIceCandidateInit };

export class WebRTCYjsProvider {
  public readonly peerId = crypto.randomUUID();
  public readonly awareness: awarenessProtocol.Awareness;
  private ws: WebSocket | null = null;
  private peers = new Map<string, { pc: RTCPeerConnection; dc?: RTCDataChannel }>();
  private destroyed = false;

  constructor(
    private signalingUrl: string,
    private roomId: string,
    public readonly doc: Y.Doc,
    private onPeersChanged?: (count: number) => void
  ) {
    this.awareness = new awarenessProtocol.Awareness(doc);
    this.doc.on("update", this.handleDocUpdate);
    this.awareness.on("update", this.handleAwarenessUpdate);
    this.connectSignaling();
  }

  private connectSignaling() {
    const cleanUrl = this.signalingUrl.replace(/\/+$/, "");
    this.ws = new WebSocket(`${cleanUrl}/room/${encodeURIComponent(this.roomId)}`);

    this.ws.onopen = () => {
      this.sendSignal({ type: "hello", from: this.peerId });
    };

    this.ws.onmessage = async (event) => {
      if (typeof event.data !== "string") return;
      const msg: SignalPayload = JSON.parse(event.data);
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
    const entry: { pc: RTCPeerConnection; dc?: RTCDataChannel } = { pc };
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

    const setupChannel = (dc: RTCDataChannel) => {
      dc.binaryType = "arraybuffer";
      entry.dc = dc;

      dc.onopen = () => {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeSyncStep1(enc, this.doc);
        dc.send(encoding.toUint8Array(enc) as unknown as ArrayBuffer);

        const states = this.awareness.getStates();
        if (states.size > 0) {
          const aEnc = encoding.createEncoder();
          encoding.writeVarUint(aEnc, MSG_AWARENESS);
          encoding.writeVarUint8Array(
            aEnc,
            awarenessProtocol.encodeAwarenessUpdate(this.awareness, Array.from(states.keys()))
          );
          dc.send(encoding.toUint8Array(aEnc) as unknown as ArrayBuffer);
        }
        this.notifyPeerCount();
      };

      dc.onmessage = (e) => {
        if (!(e.data instanceof ArrayBuffer)) return;
        const decoder = decoding.createDecoder(new Uint8Array(e.data));
        const msgType = decoding.readVarUint(decoder);

        if (msgType === MSG_SYNC) {
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, MSG_SYNC);
          syncProtocol.readSyncMessage(decoder, enc, this.doc, this);
          if (encoding.length(enc) > 1 && dc.readyState === "open") {
            dc.send(encoding.toUint8Array(enc) as unknown as ArrayBuffer);
          }
        } else if (msgType === MSG_AWARENESS) {
          const update = decoding.readVarUint8Array(decoder);
          awarenessProtocol.applyAwarenessUpdate(this.awareness, update, this);
        }
      };

      dc.onclose = () => this.removePeer(remoteId);
    };

    if (initiator) {
      const dc = pc.createDataChannel("yjs", { ordered: true });
      setupChannel(dc);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.sendSignal({ type: "offer", from: this.peerId, to: remoteId, sdp: offer });
    } else {
      pc.ondatachannel = (e) => setupChannel(e.channel);
    }

    return entry;
  }

  private removePeer(remoteId: string) {
    const entry = this.peers.get(remoteId);
    if (!entry) return;
    entry.dc?.close();
    entry.pc.close();
    this.peers.delete(remoteId);
    this.notifyPeerCount();
  }

  private notifyPeerCount() {
    const open = Array.from(this.peers.values()).filter((p) => p.dc?.readyState === "open").length;
    this.onPeersChanged?.(open);
  }

  private broadcast(data: Uint8Array) {
    for (const { dc } of this.peers.values()) {
      if (dc?.readyState === "open") {
        dc.send(data as unknown as ArrayBuffer);
      }
    }
  }

  private handleDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeUpdate(enc, update);
    this.broadcast(encoding.toUint8Array(enc));
  };

  private handleAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown
  ) => {
    if (origin === this) return;
    const changed = added.concat(updated, removed);
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_AWARENESS);
    encoding.writeVarUint8Array(
      enc,
      awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)
    );
    this.broadcast(encoding.toUint8Array(enc));
  };

  public destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.doc.off("update", this.handleDocUpdate);
    this.awareness.off("update", this.handleAwarenessUpdate);
    awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], "local");
    for (const id of Array.from(this.peers.keys())) {
      this.removePeer(id);
    }
    this.ws?.close();
  }
}
