import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { sha256Hex } from "./crypto";
import type { SignalingConfig } from "./types";

const NOSTR_EPHEMERAL_KIND = 25050;
const BUILTIN_CF_URL = "wss://obsidian-p2p-signaling.freyster-dev.workers.dev";
const BUILTIN_NOSTR_RELAYS = [
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://relay.damus.io",
  "wss://relay.nostr.band",
];

export class SignalTransport {
  private cfWs: WebSocket | null = null;
  private cfState: "connecting" | "open" | "closed" = "closed";
  private cfRetryTimer: number | null = null;
  private cfFailCount = 0;

  private nostrSockets = new Map<string, WebSocket>();
  private nostrRetryTimers = new Map<string, number>();
  private nostrSk = generateSecretKey();
  private roomTag = "";
  private relayList: string[] = [...BUILTIN_NOSTR_RELAYS];

  private seenIds: string[] = [];
  private seenSet = new Set<string>();
  private destroyed = false;
  private subId = crypto.randomUUID().slice(0, 12);
  private lastErr = "";

  constructor(
    private getConfig: () => SignalingConfig,
    private roomId: string,
    private callbacks: {
      onAnyOpen: () => void;
      onMessage: (data: Record<string, unknown>) => void;
      onStateChange: () => void;
    }
  ) {
    void this.init();
  }

  private async init() {
    this.roomTag = (await sha256Hex(`obsidian-p2p:${this.roomId}`)).slice(0, 32);
    if (this.destroyed) return;
    this.connectAll();
  }

  public getStatusLabel(): string {
    const cfOk = this.cfState === "open";
    let nostrOk = 0;
    for (const ws of this.nostrSockets.values()) {
      if (ws.readyState === WebSocket.OPEN) nostrOk++;
    }
    if (cfOk && nostrOk > 0) return `CF+Nostr(${nostrOk})`;
    if (cfOk) return "CF ok";
    if (nostrOk > 0) return `Nostr(${nostrOk}/${this.relayList.length})`;
    if (this.cfState === "connecting" || this.nostrSockets.size > 0) return "connecting";
    return "offline";
  }

  public getDiagnostics(): string {
    let nostrOk = 0;
    for (const ws of this.nostrSockets.values()) {
      if (ws.readyState === WebSocket.OPEN) nostrOk++;
    }
    const base = `CF:${this.cfState} · Nostr:${nostrOk}/${this.relayList.length}`;
    return this.lastErr ? `${base} · ${this.lastErr}` : base;
  }

  public isAnyOpen(): boolean {
    if (this.cfState === "open") return true;
    for (const ws of this.nostrSockets.values()) {
      if (ws.readyState === WebSocket.OPEN) return true;
    }
    return false;
  }

  private connectAll() {
    if (this.destroyed) return;
    const cfg = this.getConfig();
    const cfUrl = cfg.cfUrl?.trim() || BUILTIN_CF_URL;
    this.connectCloudflare(cfUrl);

    const relays = new Set<string>(BUILTIN_NOSTR_RELAYS);
    for (const r of cfg.nostrRelays || []) {
      const clean = r.trim().replace(/\/+$/, "");
      if (clean.startsWith("wss://") || clean.startsWith("ws://")) relays.add(clean);
    }
    this.relayList = Array.from(relays);
    for (const url of this.relayList) {
      this.connectNostrRelay(url);
    }
  }

  private handleIncoming(raw: Record<string, unknown>) {
    const mid = typeof raw._mid === "string" ? raw._mid : undefined;
    if (mid) {
      if (this.seenSet.has(mid)) return;
      this.seenSet.add(mid);
      this.seenIds.push(mid);
      if (this.seenIds.length > 600) {
        const old = this.seenIds.shift()!;
        this.seenSet.delete(old);
      }
    }
    this.callbacks.onMessage(raw);
  }

  private connectCloudflare(baseUrl: string) {
    if (this.destroyed || this.cfWs) return;
    if (this.cfRetryTimer !== null) {
      clearTimeout(this.cfRetryTimer);
      this.cfRetryTimer = null;
    }
    const clean = baseUrl.trim().replace(/\/+$/, "");
    if (!clean) return;

    let ws: WebSocket;
    try {
      this.cfState = "connecting";
      ws = new WebSocket(`${clean}/room/${encodeURIComponent(this.roomId)}`);
    } catch {
      this.cfState = "closed";
      this.lastErr = "CF init err";
      this.scheduleCfRetry();
      this.callbacks.onStateChange();
      return;
    }
    this.cfWs = ws;

    ws.onopen = () => {
      if (this.cfWs !== ws || this.destroyed) return;
      this.cfState = "open";
      this.cfFailCount = 0;
      this.callbacks.onStateChange();
      this.callbacks.onAnyOpen();
    };

    ws.onmessage = (e) => {
      if (this.cfWs !== ws || typeof e.data !== "string") return;
      try {
        const parsed = JSON.parse(e.data) as Record<string, unknown>;
        this.handleIncoming(parsed);
      } catch {}
    };

    ws.onerror = () => {
      if (this.cfWs !== ws) return;
      this.cfState = "closed";
      this.callbacks.onStateChange();
    };

    ws.onclose = (ev) => {
      if (this.cfWs !== ws) return;
      this.cfWs = null;
      this.cfState = "closed";
      if (ev.code && ev.code !== 1000) this.lastErr = `CF:${ev.code}`;
      this.callbacks.onStateChange();
      this.scheduleCfRetry();
    };
  }

  private scheduleCfRetry() {
    if (this.destroyed || this.cfRetryTimer !== null) return;
    const steps = [15000, 45000, 90000, 180000];
    const delay = steps[Math.min(this.cfFailCount, steps.length - 1)];
    this.cfFailCount++;
    this.cfRetryTimer = window.setTimeout(() => {
      this.cfRetryTimer = null;
      this.connectCloudflare(this.getConfig().cfUrl?.trim() || BUILTIN_CF_URL);
    }, delay);
  }

  private connectNostrRelay(relayUrl: string) {
    if (this.destroyed || this.nostrSockets.has(relayUrl)) return;
    const oldTimer = this.nostrRetryTimers.get(relayUrl);
    if (oldTimer !== undefined) {
      clearTimeout(oldTimer);
      this.nostrRetryTimers.delete(relayUrl);
    }

    let ws: WebSocket;
    try {
      ws = new WebSocket(relayUrl);
    } catch {
      this.scheduleNostrRetry(relayUrl);
      return;
    }
    this.nostrSockets.set(relayUrl, ws);

    ws.onopen = () => {
      if (this.nostrSockets.get(relayUrl) !== ws || this.destroyed) return;
      try {
        ws.send(
          JSON.stringify([
            "REQ",
            this.subId,
            { kinds: [NOSTR_EPHEMERAL_KIND], "#t": [this.roomTag] },
          ])
        );
      } catch {}
      this.callbacks.onStateChange();
      this.callbacks.onAnyOpen();
    };

    ws.onmessage = (e) => {
      if (this.nostrSockets.get(relayUrl) !== ws || typeof e.data !== "string") return;
      try {
        const arr = JSON.parse(e.data) as unknown[];
        if (!Array.isArray(arr) || arr[0] !== "EVENT" || typeof arr[2] !== "object" || !arr[2]) {
          return;
        }
        const ev = arr[2] as { content?: string };
        if (typeof ev.content !== "string") return;
        const parsed = JSON.parse(ev.content) as Record<string, unknown>;
        this.handleIncoming(parsed);
      } catch {}
    };

    ws.onclose = () => {
      if (this.nostrSockets.get(relayUrl) !== ws) return;
      this.nostrSockets.delete(relayUrl);
      this.callbacks.onStateChange();
      this.scheduleNostrRetry(relayUrl);
    };

    ws.onerror = () => {
      if (this.nostrSockets.get(relayUrl) !== ws) return;
      this.callbacks.onStateChange();
    };
  }

  private scheduleNostrRetry(relayUrl: string) {
    if (this.destroyed || this.nostrRetryTimers.has(relayUrl)) return;
    const t = window.setTimeout(() => {
      this.nostrRetryTimers.delete(relayUrl);
      this.connectNostrRelay(relayUrl);
    }, 8000);
    this.nostrRetryTimers.set(relayUrl, t);
  }

  public send(payload: Record<string, unknown>) {
    if (this.destroyed) return;
    const tagged = { ...payload, _mid: crypto.randomUUID().slice(0, 12) };
    const json = JSON.stringify(tagged);

    if (this.cfWs?.readyState === WebSocket.OPEN) {
      try {
        this.cfWs.send(json);
      } catch {}
    }

    if (this.roomTag) {
      let nostrFrame: string | null = null;
      for (const ws of this.nostrSockets.values()) {
        if (ws.readyState === WebSocket.OPEN) {
          if (!nostrFrame) {
            const ev = finalizeEvent(
              {
                kind: NOSTR_EPHEMERAL_KIND,
                created_at: Math.floor(Date.now() / 1000),
                tags: [["t", this.roomTag]],
                content: json,
              },
              this.nostrSk
            );
            nostrFrame = JSON.stringify(["EVENT", ev]);
          }
          try {
            ws.send(nostrFrame);
          } catch {}
        }
      }
    }
  }

  public reconnectNow() {
    if (this.destroyed) return;
    this.cfFailCount = 0;
    this.lastErr = "";
    this.closeSockets();
    this.connectAll();
  }

  private closeSockets() {
    if (this.cfRetryTimer !== null) {
      clearTimeout(this.cfRetryTimer);
      this.cfRetryTimer = null;
    }
    const oldCf = this.cfWs;
    this.cfWs = null;
    this.cfState = "closed";
    oldCf?.close();

    for (const t of this.nostrRetryTimers.values()) clearTimeout(t);
    this.nostrRetryTimers.clear();
    for (const ws of this.nostrSockets.values()) {
      ws.close();
    }
    this.nostrSockets.clear();
  }

  public destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.closeSockets();
  }
}
