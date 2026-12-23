export type SignalingMode = "auto" | "cloudflare" | "nostr";

export interface SignalingConfig {
  mode: SignalingMode;
  cfUrl: string;
  nostrRelays: string[];
}

export type ShareType = "folder" | "note";
export type PathPerm = "none" | "read" | "write";
export type ExplicitPathRule = "inherit" | PathPerm;

export interface StoredIdentity {
  pubKeyId: string;
  signingPublicJwk: JsonWebKey;
  signingPrivateJwk: JsonWebKey;
  ecdhPublicJwk: JsonWebKey;
  ecdhPrivateJwk: JsonWebKey;
}

export interface KeyBackupFile {
  v: 1;
  displayName: string;
  identity: StoredIdentity;
  exportedAt: number;
}

export interface UserKeyBundle {
  v: 1;
  pubKeyId: string;
  name: string;
  signingPublicJwk: JsonWebKey;
  ecdhPublicJwk: JsonWebKey;
}

export interface ContactEntry {
  pubKeyId: string;
  name: string;
  signingPublicJwk: JsonWebKey;
  ecdhPublicJwk: JsonWebKey;
  addedAt: number;
}

export interface WrappedCek {
  ivB64: string;
  ciphertextB64: string;
  senderEcdhJwk: JsonWebKey;
}

export type LedgerOp =
  | {
      opId: string;
      seq: number;
      op: "init";
      pubKeyId: string;
      signingJwk: JsonWebKey;
      ecdhJwk: JsonWebKey;
      name: string;
      ts: number;
      sig: string;
    }
  | {
      opId: string;
      seq: number;
      op: "add_member";
      targetPubKeyId: string;
      targetSigningJwk: JsonWebKey;
      targetEcdhJwk: JsonWebKey;
      targetName: string;
      parentPubKeyId: string;
      ts: number;
      actorPubKeyId: string;
      sig: string;
    }
  | {
      opId: string;
      seq: number;
      op: "set_path_perm";
      targetPubKeyId: string;
      scopePath: string;
      rule: ExplicitPathRule;
      ts: number;
      actorPubKeyId: string;
      sig: string;
    }
  | {
      opId: string;
      seq: number;
      op: "wrap_scope_key";
      targetPubKeyId: string;
      scopePath: string;
      epoch: number;
      wrappedKey: WrappedCek;
      ts: number;
      actorPubKeyId: string;
      sig: string;
    }
  | {
      opId: string;
      seq: number;
      op: "reassign_manager";
      targetPubKeyId: string;
      newParentPubKeyId: string;
      ts: number;
      actorPubKeyId: string;
      sig: string;
    }
  | {
      opId: string;
      seq: number;
      op: "revoke";
      targetPubKeyId: string;
      ts: number;
      actorPubKeyId: string;
      sig: string;
    };

export interface ShareConfig {
  shareId: string;
  name: string;
  type: ShareType;
  localPath: string;
  ownerPubKeyId: string;
  ownerSigningJwk: JsonWebKey;
  ownerEcdhJwk: JsonWebKey;
  signalingUrl: string;
  enabled: boolean;
  ownerScopeKeys?: Record<string, { epoch: number; keyB64: string }>;
}

export interface ShareLinkPayload {
  v: 1;
  shareId: string;
  name: string;
  type: ShareType;
  ownerPubKeyId: string;
  ownerSigningJwk: JsonWebKey;
  ownerEcdhJwk: JsonWebKey;
  signalingUrl: string;
}

export interface PendingOffer {
  id: string;
  shareId: string;
  targetPubKeyId: string;
  targetEcdhJwk: JsonWebKey;
  payload: ShareLinkPayload;
}

export interface IncomingShare {
  payload: ShareLinkPayload;
  fromName: string;
  receivedAt: number;
}

export interface TransferItem {
  id: string;
  shareId: string;
  shareName: string;
  fileName: string;
  direction: "upload" | "download";
  targetLabel: string;
  totalBytes: number;
  completedBytes: number;
  status: "active" | "done" | "error";
  updatedAt: number;
}

export interface PluginSettings {
  signalingMode: SignalingMode;
  signalingUrl: string;
  nostrRelays: string;
  displayName: string;
  identity: StoredIdentity | null;
  contacts: ContactEntry[];
  shares: ShareConfig[];
  pendingOffers: PendingOffer[];
  incomingShares: IncomingShare[];
}

export const DEFAULT_SETTINGS: PluginSettings = {
  signalingMode: "auto",
  signalingUrl: "wss://obsidian-p2p-signaling.freyster-dev.workers.dev",
  nostrRelays: "wss://relay.damus.io,wss://nos.lol,wss://relay.primal.net",
  displayName: "Peer",
  identity: null,
  contacts: [],
  shares: [],
  pendingOffers: [],
  incomingShares: [],
};
