import { signText, verifyText } from "./crypto";
import type { LedgerOp, Role, WrappedCek } from "./types";

export interface MemberState {
  pubKeyId: string;
  signingJwk: JsonWebKey;
  ecdhJwk: JsonWebKey;
  name: string;
  role: Role;
  revoked: boolean;
}

export function canonicalOpBody(op: LedgerOp): string {
  const copy: Record<string, unknown> = { ...op };
  delete copy.sig;
  return JSON.stringify(copy, Object.keys(copy).sort());
}

export async function signLedgerOp<T extends Omit<LedgerOp, "sig">>(
  privateJwk: JsonWebKey,
  op: T
): Promise<T & { sig: string }> {
  const sig = await signText(privateJwk, canonicalOpBody(op as unknown as LedgerOp));
  return { ...op, sig };
}

export class PermissionLedger {
  private ops: LedgerOp[] = [];
  private members = new Map<string, MemberState>();
  private wrappedKeys = new Map<string, { epoch: number; wrappedCek: WrappedCek }>();
  private currentEpoch = 1;

  constructor(
    public readonly ownerPubKeyId: string,
    public readonly ownerSigningJwk: JsonWebKey
  ) {}

  public getOps(): LedgerOp[] {
    return [...this.ops];
  }

  public getNextSeq(): number {
    return this.ops.length === 0 ? 1 : this.ops[this.ops.length - 1].seq + 1;
  }

  public getEpoch(): number {
    return this.currentEpoch;
  }

  public getMembers(): MemberState[] {
    return Array.from(this.members.values());
  }

  public getRole(pubKeyId: string): Role | null {
    const m = this.members.get(pubKeyId);
    if (!m || m.revoked) return null;
    return m.role;
  }

  public isAuthorizedWriter(pubKeyId: string): boolean {
    const role = this.getRole(pubKeyId);
    return role === "owner" || role === "editor";
  }

  public isAuthorizedReader(pubKeyId: string): boolean {
    return this.getRole(pubKeyId) !== null;
  }

  public getSigningJwk(pubKeyId: string): JsonWebKey | null {
    const m = this.members.get(pubKeyId);
    return m && !m.revoked ? m.signingJwk : null;
  }

  public getWrappedKeyFor(pubKeyId: string): { epoch: number; wrappedCek: WrappedCek } | null {
    return this.wrappedKeys.get(pubKeyId) ?? null;
  }

  public async mergeOps(incoming: LedgerOp[]): Promise<boolean> {
    let changed = false;
    const sorted = [...incoming].sort((a, b) => a.seq - b.seq);

    for (const op of sorted) {
      if (this.ops.some((existing) => existing.seq === op.seq)) continue;
      const valid = await this.verifyOp(op);
      if (!valid) continue;

      this.ops.push(op);
      this.applyOp(op);
      changed = true;
    }

    if (changed) {
      this.ops.sort((a, b) => a.seq - b.seq);
    }
    return changed;
  }

  private async verifyOp(op: LedgerOp): Promise<boolean> {
    if (op.op === "init") {
      if (op.pubKeyId !== this.ownerPubKeyId) return false;
      return verifyText(this.ownerSigningJwk, op.sig, canonicalOpBody(op));
    }
    if (op.actorPubKeyId !== this.ownerPubKeyId) return false;
    return verifyText(this.ownerSigningJwk, op.sig, canonicalOpBody(op));
  }

  private applyOp(op: LedgerOp) {
    if (op.op === "init") {
      this.members.set(op.pubKeyId, {
        pubKeyId: op.pubKeyId,
        signingJwk: op.signingJwk,
        ecdhJwk: op.ecdhJwk,
        name: op.name,
        role: "owner",
        revoked: false,
      });
    } else if (op.op === "grant") {
      this.members.set(op.targetPubKeyId, {
        pubKeyId: op.targetPubKeyId,
        signingJwk: op.targetSigningJwk,
        ecdhJwk: op.targetEcdhJwk,
        name: op.targetName,
        role: op.role,
        revoked: false,
      });
      this.currentEpoch = Math.max(this.currentEpoch, op.epoch);
      this.wrappedKeys.set(op.targetPubKeyId, {
        epoch: op.epoch,
        wrappedCek: op.wrappedCek,
      });
    } else if (op.op === "wrap_key") {
      this.currentEpoch = Math.max(this.currentEpoch, op.epoch);
      this.wrappedKeys.set(op.targetPubKeyId, {
        epoch: op.epoch,
        wrappedCek: op.wrappedCek,
      });
    } else if (op.op === "revoke") {
      const m = this.members.get(op.targetPubKeyId);
      if (m) m.revoked = true;
      this.wrappedKeys.delete(op.targetPubKeyId);
      this.currentEpoch = Math.max(this.currentEpoch, op.epoch);
    }
  }
}
