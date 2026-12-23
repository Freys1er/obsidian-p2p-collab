import type { ShareLinkPayload, StoredIdentity, UserKeyBundle, WrappedCek } from "./types";

export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToUint8(b64: string): Uint8Array {
  // Tolerate whitespace, missing padding, and base64url chars (common when pasting)
  let clean = b64.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  clean = clean.replace(/=+$/g, "");
  const mod = clean.length % 4;
  if (mod === 1) {
    throw new Error("Invalid base64 string");
  }
  if (mod === 2) clean += "==";
  else if (mod === 3) clean += "=";
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeKeyBundle(bundle: UserKeyBundle): string {
  const json = JSON.stringify(bundle);
  return `p2p-key:${uint8ToBase64(new TextEncoder().encode(json))}`;
}

export function decodeKeyBundle(raw: string): UserKeyBundle {
  const clean = raw.replace(/\s+/g, "").replace(/^p2p-key:/, "");
  const json = new TextDecoder().decode(base64ToUint8(clean));
  const parsed = JSON.parse(json) as UserKeyBundle;
  if (!parsed.pubKeyId || !parsed.signingPublicJwk || !parsed.ecdhPublicJwk) {
    throw new Error("Invalid public key bundle");
  }
  return parsed;
}

export function encodeShareLink(payload: ShareLinkPayload): string {
  const json = JSON.stringify(payload);
  return `p2p-share:${uint8ToBase64(new TextEncoder().encode(json))}`;
}

export function decodeShareLink(raw: string): ShareLinkPayload {
  const clean = raw.replace(/\s+/g, "").replace(/^p2p-share:/, "");
  const json = new TextDecoder().decode(base64ToUint8(clean));
  const parsed = JSON.parse(json) as ShareLinkPayload;
  if (!parsed.shareId || !parsed.ownerPubKeyId || !parsed.ownerSigningJwk) {
    throw new Error("Invalid share code");
  }
  return parsed;
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const hash = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function generateIdentity(): Promise<StoredIdentity> {
  const signingPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const ecdhPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );

  const signingPublicJwk = await crypto.subtle.exportKey("jwk", signingPair.publicKey);
  const signingPrivateJwk = await crypto.subtle.exportKey("jwk", signingPair.privateKey);
  const ecdhPublicJwk = await crypto.subtle.exportKey("jwk", ecdhPair.publicKey);
  const ecdhPrivateJwk = await crypto.subtle.exportKey("jwk", ecdhPair.privateKey);
  const pubKeyId = (await sha256Hex(JSON.stringify(signingPublicJwk))).slice(0, 24);

  return {
    pubKeyId,
    signingPublicJwk,
    signingPrivateJwk,
    ecdhPublicJwk,
    ecdhPrivateJwk,
  };
}

export async function signText(privateJwk: JsonWebKey, text: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "jwk",
    privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(text) as unknown as BufferSource
  );
  return uint8ToBase64(new Uint8Array(sig));
}

export async function verifyText(
  publicJwk: JsonWebKey,
  sigB64: string,
  text: string
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      publicJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      base64ToUint8(sigB64) as unknown as BufferSource,
      new TextEncoder().encode(text) as unknown as BufferSource
    );
  } catch {
    return false;
  }
}

export async function generateRawCek(): Promise<Uint8Array> {
  return crypto.getRandomValues(new Uint8Array(32));
}

export async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw as unknown as BufferSource, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptBytes(
  cekRaw: Uint8Array,
  plaintext: Uint8Array
): Promise<{ ivB64: string; ciphertextB64: string }> {
  const key = await importAesKey(cekRaw);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as unknown as BufferSource },
    key,
    plaintext as unknown as BufferSource
  );
  return {
    ivB64: uint8ToBase64(iv),
    ciphertextB64: uint8ToBase64(new Uint8Array(ct)),
  };
}

export async function decryptBytes(
  cekRaw: Uint8Array,
  ivB64: string,
  ciphertextB64: string
): Promise<Uint8Array> {
  const key = await importAesKey(cekRaw);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToUint8(ivB64) as unknown as BufferSource },
    key,
    base64ToUint8(ciphertextB64) as unknown as BufferSource
  );
  return new Uint8Array(pt);
}

async function deriveSharedAesKey(
  myEcdhPrivateJwk: JsonWebKey,
  peerEcdhPublicJwk: JsonWebKey
): Promise<Uint8Array> {
  const priv = await crypto.subtle.importKey(
    "jwk",
    myEcdhPrivateJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );
  const pub = await crypto.subtle.importKey(
    "jwk",
    peerEcdhPublicJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256);
  const digest = await crypto.subtle.digest("SHA-256", bits);
  return new Uint8Array(digest);
}

export async function wrapCekForPeer(
  myEcdhPrivateJwk: JsonWebKey,
  myEcdhPublicJwk: JsonWebKey,
  peerEcdhPublicJwk: JsonWebKey,
  cekRaw: Uint8Array
): Promise<WrappedCek> {
  const kek = await deriveSharedAesKey(myEcdhPrivateJwk, peerEcdhPublicJwk);
  const enc = await encryptBytes(kek, cekRaw);
  return {
    ivB64: enc.ivB64,
    ciphertextB64: enc.ciphertextB64,
    senderEcdhJwk: myEcdhPublicJwk,
  };
}

export async function unwrapCekFromPeer(
  myEcdhPrivateJwk: JsonWebKey,
  wrapped: WrappedCek
): Promise<Uint8Array> {
  const kek = await deriveSharedAesKey(myEcdhPrivateJwk, wrapped.senderEcdhJwk);
  return decryptBytes(kek, wrapped.ivB64, wrapped.ciphertextB64);
}
