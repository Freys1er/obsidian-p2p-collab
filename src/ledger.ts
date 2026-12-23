import { signText, verifyText } from "./crypto";
import type { ExplicitPathRule, LedgerOp, PathPerm, WrappedCek } from "./types";

export const MANIFEST_SCOPE = "__manifest__";

export interface MemberState {
  pubKeyId: string;
  signingJwk: JsonWebKey;
  ecdhJwk: JsonWebKey;
  name: string;
  parentPubKeyId: string | null;
  revoked: boolean;
  /** Explicit rules keyed by scopePath (e.g. ".", "University", "University/Lab.md") */
  pathRules: Map<string, PathPerm>;
}

const PERM_RANK: Record<PathPerm, number> = { none: 0, read: 1, write: 2 };

function minPerm(a: PathPerm, b: PathPerm): PathPerm {
  return PERM_RANK[a] <= PERM_RANK[b] ? a : b;
}

export function normalizeScopePath(p: string): string {
  const clean = p.replace(/^\/+|\/+$/g, "");
  return clean === "" ? "." : clean;
}

export function doesScopeCover(scopePath: string, targetPath: string): boolean {
  const s = normalizeScopePath(scopePath);
  const t = normalizeScopePath(targetPath);
  if (s === ".") return true;
  if (t === ".") return false;
  return t === s || t.startsWith(s + "/");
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
  private deferredOps: LedgerOp[] = [];
  private members = new Map<string, MemberState>();
  /** targetPubKeyId -> scopePath -> { epoch, wrappedKey } */
  private wrappedKeys = new Map<string, Map<string, { epoch: number; wrappedKey: WrappedCek }>>();
  private definedScopes = new Set<string>([MANIFEST_SCOPE, "."]);
  private scopeEpochs = new Map<string, number>();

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

  public getScopeEpoch(scopePath: string): number {
    return this.scopeEpochs.get(scopePath) ?? 1;
  }

  public getDefinedScopes(): string[] {
    return Array.from(this.definedScopes).filter((s) => s !== MANIFEST_SCOPE);
  }

  public getEncryptionScopeFor(relPath: string): string {
    const clean = normalizeScopePath(relPath);
    let best = ".";
    for (const s of this.definedScopes) {
      if (s === MANIFEST_SCOPE) continue;
      if (doesScopeCover(s, clean)) {
        if (best === "." || (s !== "." && s.length > best.length)) {
          best = s;
        }
      }
    }
    return best;
  }

  public getMembers(): MemberState[] {
    return Array.from(this.members.values());
  }

  public getMember(pubKeyId: string): MemberState | undefined {
    return this.members.get(pubKeyId);
  }

  public getChildren(parentPubKeyId: string | null): MemberState[] {
    return Array.from(this.members.values()).filter((m) => m.parentPubKeyId === parentPubKeyId);
  }

  public isActiveMember(pubKeyId: string): boolean {
    const visited = new Set<string>();
    let cur = this.members.get(pubKeyId);
    while (cur) {
      if (visited.has(cur.pubKeyId) || cur.revoked) return false;
      visited.add(cur.pubKeyId);
      if (cur.pubKeyId === this.ownerPubKeyId && cur.parentPubKeyId === null) return true;
      if (!cur.parentPubKeyId) return false;
      cur = this.members.get(cur.parentPubKeyId);
    }
    return false;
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

  public getValidManagerCandidates(actorId: string, targetId: string): MemberState[] {
    if (!this.canManage(actorId, targetId)) return [];
    return this.getMembers().filter((m) => {
      if (!this.isActiveMember(m.pubKeyId)) return false;
      if (m.pubKeyId === targetId) return false;
      if (m.pubKeyId !== actorId && !this.isDescendant(actorId, m.pubKeyId)) return false;
      if (this.isDescendant(targetId, m.pubKeyId)) return false;
      return true;
    });
  }

  public canManage(actorId: string, targetId: string): boolean {
    if (actorId === targetId || targetId === this.ownerPubKeyId) return false;
    if (!this.isActiveMember(actorId)) return false;
    return actorId === this.ownerPubKeyId || this.isDescendant(actorId, targetId);
  }

  /** Evaluates a single member's own explicit rule matching relPath (longest matching rule) */
  private getOwnRulePerm(member: MemberState, relPath: string): PathPerm {
    const clean = normalizeScopePath(relPath);
    let bestLen = -1;
    let bestPerm: PathPerm = "none";

    for (const [scope, perm] of member.pathRules.entries()) {
      if (doesScopeCover(scope, clean)) {
        const len = scope === "." ? 0 : scope.length;
        if (len > bestLen) {
          bestLen = len;
          bestPerm = perm;
        }
      }
    }
    return bestPerm;
  }

  /** Effective permission on relPath, intersected along the manager chain up to Owner */
  public getEffectivePathPermission(pubKeyId: string, relPath: string): PathPerm {
    if (!this.isActiveMember(pubKeyId)) return "none";
    if (pubKeyId === this.ownerPubKeyId) return "write";

    const visited = new Set<string>();
    let cur = this.members.get(pubKeyId);
    let perm: PathPerm = "write";

    while (cur) {
      if (visited.has(cur.pubKeyId) || cur.revoked) return "none";
      visited.add(cur.pubKeyId);

      if (cur.pubKeyId === this.ownerPubKeyId && cur.parentPubKeyId === null) {
        return perm;
      }
      const ownPerm = this.getOwnRulePerm(cur, relPath);
      perm = minPerm(perm, ownPerm);
      if (perm === "none") return "none";

      if (!cur.parentPubKeyId) return "none";
      cur = this.members.get(cur.parentPubKeyId);
    }
    return "none";
  }

  public hasAnyWritePermission(pubKeyId: string): boolean {
    if (!this.isActiveMember(pubKeyId)) return false;
    if (pubKeyId === this.ownerPubKeyId) return true;
    const m = this.members.get(pubKeyId);
    if (!m) return false;
    for (const [scope, p] of m.pathRules.entries()) {
      if (p === "write" && this.getEffectivePathPermission(pubKeyId, scope) === "write") {
        return true;
      }
    }
    return false;
  }

  public hasAnyReadPermission(pubKeyId: string): boolean {
    if (!this.isActiveMember(pubKeyId)) return false;
    if (pubKeyId === this.ownerPubKeyId) return true;
    const m = this.members.get(pubKeyId);
    if (!m) return false;
    for (const [scope, p] of m.pathRules.entries()) {
      if (p !== "none" && this.getEffectivePathPermission(pubKeyId, scope) !== "none") {
        return true;
      }
    }
    return false;
  }

  public getExplicitRules(pubKeyId: string): Array<{ scopePath: string; perm: PathPerm }> {
    const m = this.members.get(pubKeyId);
    if (!m) return [];
    return Array.from(m.pathRules.entries())
      .map(([scopePath, perm]) => ({ scopePath, perm }))
      .sort((a, b) => a.scopePath.localeCompare(b.scopePath));
  }

  public getMemberSummaryLabel(pubKeyId: string): string {
    if (!this.isActiveMember(pubKeyId)) return "REVOKED";
    if (pubKeyId === this.ownerPubKeyId) return "OWNER";
    const childCount = this.getChildren(pubKeyId).filter((c) => !c.revoked).length;
    const ruleCount = this.getExplicitRules(pubKeyId).length;
    const mgrTag = childCount > 0 ? ` · Manager (${childCount})` : "";
    return `${ruleCount} rule${ruleCount === 1 ? "" : "s"}${mgrTag}`;
  }

  public getSigningJwk(pubKeyId: string): JsonWebKey | null {
    if (!this.isActiveMember(pubKeyId)) return null;
    return this.members.get(pubKeyId)?.signingJwk ?? null;
  }

  public getWrappedScopeKeysFor(
    pubKeyId: string
  ): Map<string, { epoch: number; wrappedKey: WrappedCek }> {
    return this.wrappedKeys.get(pubKeyId) ?? new Map();
  }

  public async mergeOps(incoming: LedgerOp[]): Promise<LedgerOp[]> {
    const accepted: LedgerOp[] = [];
    for (const op of incoming) {
      if (op.opId && !this.seenOpIds.has(op.opId) && !this.deferredOps.some((d) => d.opId === op.opId)) {
        this.deferredOps.push(op);
      }
    }
    this.deferredOps.sort((a, b) => a.ts - b.ts || a.seq - b.seq);

    let progressed = true;
    while (progressed && this.deferredOps.length > 0) {
      progressed = false;
      for (let i = 0; i < this.deferredOps.length; i++) {
        const op = this.deferredOps[i];
        if (this.seenOpIds.has(op.opId)) {
          this.deferredOps.splice(i, 1);
          i--;
          continue;
        }
        if (await this.verifyOp(op)) {
          this.seenOpIds.add(op.opId);
          this.ops.push(op);
          this.applyOp(op);
          this.deferredOps.splice(i, 1);
          i--;
          progressed = true;
          accepted.push(op);
        }
      }
    }

    if (accepted.length > 0) {
      this.ops.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    }
    return accepted;
  }

  private async verifyOp(op: LedgerOp): Promise<boolean> {
    if (op.op === "init") {
      if (op.pubKeyId !== this.ownerPubKeyId) return false;
      return verifyText(this.ownerSigningJwk, op.sig, canonicalOpBody(op));
    }

    const actor = this.members.get(op.actorPubKeyId);
    if (!actor || !this.isActiveMember(op.actorPubKeyId)) return false;
    const sigOk = await verifyText(actor.signingJwk, op.sig, canonicalOpBody(op));
    if (!sigOk) return false;

    if (op.op === "add_member") {
      if (op.targetPubKeyId === this.ownerPubKeyId) return false;
      const existing = this.members.get(op.targetPubKeyId);
      if (!existing) {
        return (
          op.parentPubKeyId === op.actorPubKeyId ||
          (op.actorPubKeyId === this.ownerPubKeyId && this.members.has(op.parentPubKeyId))
        );
      }
      return (
        op.actorPubKeyId === this.ownerPubKeyId ||
        this.isDescendant(op.actorPubKeyId, op.targetPubKeyId)
      );
    }

    if (op.op === "set_path_perm") {
      if (!this.canManage(op.actorPubKeyId, op.targetPubKeyId)) return false;
      const scope = normalizeScopePath(op.scopePath);
      const actorPerm = this.getEffectivePathPermission(op.actorPubKeyId, scope);
      if (op.rule === "write" && actorPerm !== "write") return false;
      if (op.rule === "read" && actorPerm === "none") return false;
      return true;
    }

    if (op.op === "wrap_scope_key") {
      if (!this.isActiveMember(op.targetPubKeyId)) return false;
      if (op.scopePath !== MANIFEST_SCOPE) {
        const actorPerm = this.getEffectivePathPermission(op.actorPubKeyId, op.scopePath);
        const targetPerm = this.getEffectivePathPermission(op.targetPubKeyId, op.scopePath);
        if (actorPerm === "none" || targetPerm === "none") return false;
      }
      return true;
    }

    if (op.op === "reassign_manager") {
      if (op.targetPubKeyId === this.ownerPubKeyId) return false;
      if (!this.canManage(op.actorPubKeyId, op.targetPubKeyId)) return false;
      if (!this.isActiveMember(op.newParentPubKeyId)) return false;
      if (
        op.newParentPubKeyId !== op.actorPubKeyId &&
        !this.isDescendant(op.actorPubKeyId, op.newParentPubKeyId)
      ) {
        return false;
      }
      if (
        op.newParentPubKeyId === op.targetPubKeyId ||
        this.isDescendant(op.targetPubKeyId, op.newParentPubKeyId)
      ) {
        return false;
      }
      return true;
    }

    if (op.op === "revoke") {
      return this.canManage(op.actorPubKeyId, op.targetPubKeyId);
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
        revoked: false,
        pathRules: new Map([[".", "write"]]),
      });
    } else if (op.op === "add_member") {
      const existing = this.members.get(op.targetPubKeyId);
      if (existing) {
        existing.revoked = false;
        existing.name = op.targetName;
        existing.signingJwk = op.targetSigningJwk;
        existing.ecdhJwk = op.targetEcdhJwk;
      } else {
        this.members.set(op.targetPubKeyId, {
          pubKeyId: op.targetPubKeyId,
          signingJwk: op.targetSigningJwk,
          ecdhJwk: op.targetEcdhJwk,
          name: op.targetName,
          parentPubKeyId: op.parentPubKeyId,
          revoked: false,
          pathRules: new Map(),
        });
      }
    } else if (op.op === "set_path_perm") {
      const m = this.members.get(op.targetPubKeyId);
      if (!m) return;
      const scope = normalizeScopePath(op.scopePath);
      const rule: ExplicitPathRule = op.rule;
      if (rule === "inherit") {
        m.pathRules.delete(scope);
      } else {
        m.pathRules.set(scope, rule);
      }
    } else if (op.op === "wrap_scope_key") {
      this.definedScopes.add(op.scopePath);
      const prevEpoch = this.scopeEpochs.get(op.scopePath) ?? 0;
      if (op.epoch > prevEpoch) this.scopeEpochs.set(op.scopePath, op.epoch);

      let targetMap = this.wrappedKeys.get(op.targetPubKeyId);
      if (!targetMap) {
        targetMap = new Map();
        this.wrappedKeys.set(op.targetPubKeyId, targetMap);
      }
      const prev = targetMap.get(op.scopePath);
      if (!prev || op.epoch >= prev.epoch) {
        targetMap.set(op.scopePath, { epoch: op.epoch, wrappedKey: op.wrappedKey });
      }
    } else if (op.op === "reassign_manager") {
      const m = this.members.get(op.targetPubKeyId);
      if (m) m.parentPubKeyId = op.newParentPubKeyId;
    } else if (op.op === "revoke") {
      const m = this.members.get(op.targetPubKeyId);
      if (m) m.revoked = true;
      this.wrappedKeys.delete(op.targetPubKeyId);
    }
  }
}
