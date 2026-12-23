import { sha256Hex, unwrapCekFromPeer, wrapCekForPeer } from "./crypto";
import type { IncomingShare, PendingOffer, ShareLinkPayload, StoredIdentity } from "./types";

type InboxWireMsg =
  | { type: "inbox_hello"; pubKeyId: string }
  | { type: "inbox_ping"; from: string }
  | {
      type: "share_offer";
      from: string;
      to: string;
      ivB64: string;
      ciphertextB64: string;
      senderEcdhJwk: JsonWebKey;
    }
  | { type: "share_ack"; shareId: string; from: string; to: string };

export class InboxManager {
  private myWs: WebSocket | null = null;
  private outboxSockets = new Map<string, WebSocket>();
  private reconnectTimer: number | null = null;
  private destroyed = false;

  constructor(
    private getSignalingUrl: () => string,
    private identity: StoredIdentity,
    private getDisplayName: () => string,
    private getPendingOffers: () => PendingOffer[],
    private onOfferReceived: (incoming: IncomingShare) => Promise<void>,
    private onOfferAcked: (shareId: string, targetPubKeyId: string) => Promise<void>
  ) {}

  public start() {
    this.connectMyInbox();
    this.syncOutbox();
  }

  private connectMyInbox() {
    if (this.destroyed || this.myWs) return;
    const clean = this.getSignalingUrl().replace(/\/+$/, "");
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${clean}/room/inbox-${this.identity.pubKeyId}`);
    } catch {
      this.scheduleMyReconnect();
      return;
    }
    this.myWs = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "inbox_hello", pubKeyId: this.identity.pubKeyId } satisfies InboxWireMsg));
    };

    ws.onmessage = async (event) => {
      if (typeof event.data !== "string") return;
      let msg: InboxWireMsg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === "inbox_ping") {
        ws.send(JSON.stringify({ type: "inbox_hello", pubKeyId: this.identity.pubKeyId } satisfies InboxWireMsg));
        return;
      }

      if (msg.type === "share_offer" && msg.to === this.identity.pubKeyId) {
        try {
          const plainBytes = await unwrapCekFromPeer(this.identity.ecdhPrivateJwk, {
            ivB64: msg.ivB64,
            ciphertextB64: msg.ciphertextB64,
            senderEcdhJwk: msg.senderEcdhJwk,
          });
          const decoded = JSON.parse(new TextDecoder().decode(plainBytes)) as {
            payload: ShareLinkPayload;
            fromName: string;
          };
          const expectedId = (
            await sha256Hex(JSON.stringify(decoded.payload.ownerSigningJwk))
          ).slice(0, 24);
          if (expectedId !== decoded.payload.ownerPubKeyId) return;

          await this.onOfferReceived({
            payload: decoded.payload,
            fromName: decoded.fromName || "Owner",
            receivedAt: Date.now(),
          });

          ws.send(
            JSON.stringify({
              type: "share_ack",
              shareId: decoded.payload.shareId,
              from: this.identity.pubKeyId,
              to: msg.from,
            } satisfies InboxWireMsg)
          );
        } catch {}
      }
    };

    ws.onclose = () => {
      this.myWs = null;
      this.scheduleMyReconnect();
    };
  }

  private scheduleMyReconnect() {
    if (this.destroyed || this.reconnectTimer !== null) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connectMyInbox();
      this.syncOutbox();
    }, 5000);
  }

  public syncOutbox() {
    if (this.destroyed) return;
    const offers = this.getPendingOffers();
    const neededTargets = new Set(offers.map((o) => o.targetPubKeyId));

    // Close outbox sockets no longer needed
    for (const [targetId, ws] of this.outboxSockets.entries()) {
      if (!neededTargets.has(targetId)) {
        ws.close();
        this.outboxSockets.delete(targetId);
      }
    }

    // Open or reuse outbox sockets for pending targets
    for (const targetId of neededTargets) {
      const existing = this.outboxSockets.get(targetId);
      if (existing && existing.readyState === WebSocket.OPEN) {
        void this.sendOffersForTarget(targetId, existing);
        continue;
      }
      if (existing && existing.readyState === WebSocket.CONNECTING) continue;

      const clean = this.getSignalingUrl().replace(/\/+$/, "");
      let ws: WebSocket;
      try {
        ws = new WebSocket(`${clean}/room/inbox-${targetId}`);
      } catch {
        continue;
      }
      this.outboxSockets.set(targetId, ws);

      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "inbox_ping", from: this.identity.pubKeyId } satisfies InboxWireMsg));
        void this.sendOffersForTarget(targetId, ws);
      };

      ws.onmessage = async (event) => {
        if (typeof event.data !== "string") return;
        let msg: InboxWireMsg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (msg.type === "inbox_hello" && msg.pubKeyId === targetId) {
          await this.sendOffersForTarget(targetId, ws);
        } else if (msg.type === "share_ack" && msg.from === targetId && msg.to === this.identity.pubKeyId) {
          await this.onOfferAcked(msg.shareId, targetId);
          this.syncOutbox();
        }
      };

      ws.onclose = () => {
        if (this.outboxSockets.get(targetId) === ws) {
          this.outboxSockets.delete(targetId);
        }
      };
    }
  }

  private async sendOffersForTarget(targetId: string, ws: WebSocket) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const offers = this.getPendingOffers().filter((o) => o.targetPubKeyId === targetId);
    for (const offer of offers) {
      const plainBytes = new TextEncoder().encode(
        JSON.stringify({
          payload: offer.payload,
          fromName: this.getDisplayName() || "Owner",
        })
      );
      const wrapped = await wrapCekForPeer(
        this.identity.ecdhPrivateJwk,
        this.identity.ecdhPublicJwk,
        offer.targetEcdhJwk,
        plainBytes
      );
      ws.send(
        JSON.stringify({
          type: "share_offer",
          from: this.identity.pubKeyId,
          to: targetId,
          ivB64: wrapped.ivB64,
          ciphertextB64: wrapped.ciphertextB64,
          senderEcdhJwk: wrapped.senderEcdhJwk,
        } satisfies InboxWireMsg)
      );
    }
  }

  public destroy() {
    this.destroyed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.myWs?.close();
    this.myWs = null;
    for (const ws of this.outboxSockets.values()) {
      ws.close();
    }
    this.outboxSockets.clear();
  }
}
