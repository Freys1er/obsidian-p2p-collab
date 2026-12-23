import { sha256Hex, unwrapCekFromPeer, wrapCekForPeer } from "./crypto";
import { SignalTransport } from "./signal-transport";
import type {
  IncomingShare,
  PendingOffer,
  ShareLinkPayload,
  SignalingConfig,
  StoredIdentity,
} from "./types";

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
  private myTransport: SignalTransport | null = null;
  private outboxTransports = new Map<string, SignalTransport>();
  private destroyed = false;

  constructor(
    private getSignalConfig: () => SignalingConfig,
    private identity: StoredIdentity,
    private getDisplayName: () => string,
    private getPendingOffers: () => PendingOffer[],
    private onOfferReceived: (incoming: IncomingShare) => Promise<void>,
    private onOfferAcked: (shareId: string, targetPubKeyId: string) => Promise<void>
  ) {}

  public start() {
    if (this.destroyed) return;
    this.connectMyInbox();
    this.syncOutbox();
  }

  public reconnectAll() {
    if (this.destroyed) return;
    this.myTransport?.reconnectNow();
    for (const t of this.outboxTransports.values()) t.reconnectNow();
  }

  private connectMyInbox() {
    if (this.destroyed || this.myTransport) return;
    this.myTransport = new SignalTransport(
      this.getSignalConfig,
      `inbox-${this.identity.pubKeyId}`,
      {
        onAnyOpen: () => {
          this.myTransport?.send({
            type: "inbox_hello",
            pubKeyId: this.identity.pubKeyId,
          } satisfies InboxWireMsg);
        },
        onMessage: (raw) => {
          void this.handleMyInboxMsg(raw as unknown as InboxWireMsg);
        },
        onStateChange: () => {},
      }
    );
  }

  private async handleMyInboxMsg(msg: InboxWireMsg) {
    if (msg.type === "inbox_ping") {
      this.myTransport?.send({
        type: "inbox_hello",
        pubKeyId: this.identity.pubKeyId,
      } satisfies InboxWireMsg);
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

        this.myTransport?.send({
          type: "share_ack",
          shareId: decoded.payload.shareId,
          from: this.identity.pubKeyId,
          to: msg.from,
        } satisfies InboxWireMsg);
      } catch {}
    }
  }

  public syncOutbox() {
    if (this.destroyed) return;
    const offers = this.getPendingOffers();
    const neededTargets = new Set(offers.map((o) => o.targetPubKeyId));

    for (const [targetId, t] of this.outboxTransports.entries()) {
      if (!neededTargets.has(targetId)) {
        t.destroy();
        this.outboxTransports.delete(targetId);
      }
    }

    for (const targetId of neededTargets) {
      const existing = this.outboxTransports.get(targetId);
      if (existing) {
        if (existing.isAnyOpen()) void this.sendOffersForTarget(targetId, existing);
        continue;
      }

      const transport = new SignalTransport(this.getSignalConfig, `inbox-${targetId}`, {
        onAnyOpen: () => {
          transport.send({ type: "inbox_ping", from: this.identity.pubKeyId } satisfies InboxWireMsg);
          void this.sendOffersForTarget(targetId, transport);
        },
        onMessage: async (raw) => {
          const msg = raw as unknown as InboxWireMsg;
          if (msg.type === "inbox_hello" && msg.pubKeyId === targetId) {
            await this.sendOffersForTarget(targetId, transport);
          } else if (
            msg.type === "share_ack" &&
            msg.from === targetId &&
            msg.to === this.identity.pubKeyId
          ) {
            await this.onOfferAcked(msg.shareId, targetId);
            this.syncOutbox();
          }
        },
        onStateChange: () => {},
      });
      this.outboxTransports.set(targetId, transport);
    }
  }

  private async sendOffersForTarget(targetId: string, transport: SignalTransport) {
    if (!transport.isAnyOpen()) return;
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
      transport.send({
        type: "share_offer",
        from: this.identity.pubKeyId,
        to: targetId,
        ivB64: wrapped.ivB64,
        ciphertextB64: wrapped.ciphertextB64,
        senderEcdhJwk: wrapped.senderEcdhJwk,
      } satisfies InboxWireMsg);
    }
  }

  public destroy() {
    this.destroyed = true;
    this.myTransport?.destroy();
    this.myTransport = null;
    for (const t of this.outboxTransports.values()) t.destroy();
    this.outboxTransports.clear();
  }
}
