import { signText, verifyText } from "./crypto";
import type { EffectivePermissions, LedgerOp, WrappedCek } from "./types";

export interface MemberState {
  pubKeyId: string;
  signingJwk: JsonWebKey;
  ecdhJwk: JsonWebKey;
  name: string;
  parentPubKeyId: string | null;
  canWrite: boolean;
  canShare: boolean;
  revoked: boolean;
}

function getOpUid(op: LedgerOp): string {
  return op.opId ?? `seq-${op.seq}`;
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
  private seenOpIds = new Set<string>();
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
    let max = 0;
    for (const o of this.ops) {
      if (o.seq > max) max = o.seq;
    }
    return max + 1;
  }

  public getEpoch(): number {
    return this.currentEpoch;
  }

  public getMembers(): MemberState[] {
    return Array.from(this.members.values());
  }

  public getChildren(parentPubKeyId: string | null): MemberState[] {
    return Array.from(this.members.values()).filter((m) => m.parentPubKeyId === parentPubKeyId);
  }

  public isDescendant(ancestorId: string, targetId: string): boolean {
    if (ancestorId === targetId) return false;
    const visited = new Set<string>();
    let cur = this.members.get(targetId);
    while (cur && cur.parentPubKeyId) {
      if (visited.has(cur.pubKeyId)) return false;
      visited.add(cur.pubKeyId);
      if (cur.parentPubKeyId === ancestorId) return true;
      cur = this.members.get(cur.parentPubKeyId);
    }
    return false;
  }

  public getEffectivePermissions(pubKeyId: string): EffectivePermissions {
    const visited = new Set<string>();
    let cur = this.members.get(pubKeyId);
    if (!cur) return { canRead: false, canWrite: false, canShare: false, isOwner: false };

    let canWrite = true;
    let canShare = true;
    let reachedOwner = false;

    while (cur) {
      if (visited.has(cur.pubKeyId) || cur.revoked) {
        return { canRead: false, canWrite: false, canShare: false, isOwner: false };
      }
      visited.add(cur.pubKeyId);
      canWrite = canWrite && cur.canWrite;
      canShare = canShare && cur.canShare;

      if (cur.pubKeyId === this.ownerPubKeyId && cur.parentPubKeyId === null) {
        reachedOwner = true;
        break;
      }
      if (!cur.parentPubKeyId) break;
      cur = this.members.get(cur.parentPubKeyId);
    }

    if (!reachedOwner) {
      return { canRead: false, canWrite: false, canShare: false, isOwner: false };
    }
    return {
      canRead: true,
      canWrite,
      canShare,
      isOwner: pubKeyId === this.ownerPubKeyId,
    };
  }

  public canManage(actorId: string, targetId: string): boolean {
    if (actorId === targetId || targetId === this.ownerPubKeyId) return false;
    const actorPerms = this.getEffectivePermissions(actorId);
    if (!actorPerms.canShare) return false;
    return actorId === this.ownerPubKeyId || this.isDescendant(actorId, targetId);
  }

  public formatRoleLabel(pubKeyId: string): string {
    const p = this.getEffectivePermissions(pubKeyId);
    if (!p.canRead) return "REVOKED";
    if (p.isOwner) return "OWNER";
    if (p.canShare && p.canWrite) return "MANAGER (R/W)";
    if (p.canShare && !p.canWrite) return "MANAGER (RO)";
    if (p.canWrite) return "EDITOR";
    return "READER";
  }

  public isAuthorizedWriter(pubKeyId: string): boolean {
    return this.getEffectivePermissions(pubKeyId).canWrite;
  }

  public isAuthorizedReader(pubKeyId: string): boolean {
    return this.getEffectivePermissions(pubKeyId).canRead;
  }

  public getSigningJwk(pubKeyId: string): JsonWebKey | null {
    const m = this.members.get(pubKeyId);
    if (!m || !this.getEffectivePermissions(pubKeyId).canRead) return null;
    return m.signingJwk;
  }

  public getWrappedKeyFor(pubKeyId: string): { epoch: number; wrappedCek: WrappedCek } | null {
    return this.wrappedKeys.get(pubKeyId) ?? null;
  }

  public async mergeOps(incoming: LedgerOp[]): Promise<boolean> {
    let changed = false;
    const pending = incoming
      .filter((op) => !this.seenOpIds.has(getOpUid(op)))
      .sort((a, b) => a.ts - b.ts || a.seq - b.seq);

    let progressed = true;
    while (progressed && pending.length > 0) {
      progressed = false;
      for (let i = 0; i < pending.length; i++) {
        const op = pending[i];
        const uid = getOpUid(op);
        if (this.seenOpIds.has(uid)) {
          pending.splice(i, 1);
          i--;
          continue;
        }
        const ok = await this.verifyOp(op);
        if (ok) {
          this.seenOpIds.add(uid);
          this.ops.push(op);
          this.applyOp(op);
          pending.splice(i, 1);
          i--;
          progressed = true;
          changed = true;
        }
      }
    }

    if (changed) {
      this.ops.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    }
    return changed;
  }

  private async verifyOp(op: LedgerOp): Promise<boolean> {
    if (op.op === "init") {
      if (op.pubKeyId !== this.ownerPubKeyId) return false;
      return verifyText(this.ownerSigningJwk, op.sig, canonicalOpBody(op));
    }

    const actor = this.members.get(op.actorPubKeyId);
    if (!actor) return false;
    const actorPerms = this.getEffectivePermissions(op.actorPubKeyId);
    if (!actorPerms.canShare) return false;

    const sigValid = await verifyText(actor.signingJwk, op.sig, canonicalOpBody(op));
    if (!sigValid) return false;

    if (op.op === "grant") {
      if (op.targetPubKeyId === this.ownerPubKeyId) return false;
      const grantWrite = op.canWrite ?? (op.role === "owner" || op.role === "editor");
      const grantShare = op.canShare ?? op.role === "owner";

      if (grantWrite && !actorPerms.canWrite) return false;
      if (grantShare && !actorPerms.canShare) return false;

      const existing = this.members.get(op.targetPubKeyId);
      if (!existing) {
        const parentId = op.parentPubKeyId ?? op.actorPubKeyId;
        if (parentId !== op.actorPubKeyId) {
          if (op.actorPubKeyId !== this.ownerPubKeyId || !this.members.has(parentId)) {
            return false;
          }
        }
        return true;
      }

      return op.actorPubKeyId === this.ownerPubKeyId || this.isDescendant(op.actorPubKeyId, op.targetPubKeyId);
    }

    if (op.op === "wrap_key") {
      const existing = this.members.get(op.targetPubKeyId);
      if (!existing) return false;
      return (
        op.actorPubKeyId === this.ownerPubKeyId ||
        op.targetPubKeyId === this.ownerPubKeyId ||
        this.isDescendant(op.actorPubKeyId, op.targetPubKeyId)
      );
    }

    if (op.op === "revoke") {
      if (op.targetPubKeyId === this.ownerPubKeyId) return false;
      return (
        op.actorPubKeyId === this.ownerPubKeyId ||
        this.isDescendant(op.actorPubKeyId, op.targetPubKeyId)
      );
    }

    return false;
  }

  private applyOp(op: LedgerOp) {
    if (op.op === "init") {
      this.members.set(op.pubKeyId, {
        pubKeyId: op.pubKeyId,
        signingJwk: op.signingJwk,
        ecdhJwk: op.ecdhJwk,
        name: op.name,
        parentPubKeyId: null,
        canWrite: true,
        canShare: true,
        revoked: false,
      });
    } else if (op.op === "grant") {
      const existing = this.members.get(op.targetPubKeyId);
      const grantWrite = op.canWrite ?? (op.role === "owner" || op.role === "editor");
      const grantShare = op.canShare ?? op.role === "owner";
      const parentPubKeyId = existing
        ? existing.parentPubKeyId
        : op.parentPubKeyId ?? op.actorPubKeyId;

      this.members.set(op.targetPubKeyId, {
        pubKeyId: op.targetPubKeyId,
        signingJwk: op.targetSigningJwk,
        ecdhJwk: op.targetEcdhJwk,
        name: op.targetName,
        parentPubKeyId,
        canWrite: grantWrite,
        canShare: grantShare,
        revoked: false,
      });
      this.currentEpoch = Math.max(this.currentEpoch, op.epoch);
      const prevWrap = this.wrappedKeys.get(op.targetPubKeyId);
      if (!prevWrap || op.epoch >= prevWrap.epoch) {
        this.wrappedKeys.set(op.targetPubKeyId, {
          epoch: op.epoch,
          wrappedCek: op.wrappedCek,
        });
      }
    } else if (op.op === "wrap_key") {
      this.currentEpoch = Math.max(this.currentEpoch, op.epoch);
      const prevWrap = this.wrappedKeys.get(op.targetPubKeyId);
      if (!prevWrap || op.epoch >= prevWrap.epoch) {
        this.wrappedKeys.set(op.targetPubKeyId, {
          epoch: op.epoch,
          wrappedCek: op.wrappedCek,
        });
      }
    } else if (op.op === "revoke") {
      const m = this.members.get(op.targetPubKeyId);
      if (m) m.revoked = true;
      this.wrappedKeys.delete(op.targetPubKeyId);
      this.currentEpoch = Math.max(this.currentEpoch, op.epoch);
    }
  }
}
