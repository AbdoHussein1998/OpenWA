import { hasSafeCrashLineage } from './session-crash-recovery';
import { SessionRuntimeAttempt } from '../proxy/entities/session-runtime-attempt.entity';
import { performance } from 'node:perf_hooks';
import { IsNull, MoreThan, Repository } from 'typeorm';
import { Session, SessionStatus } from './entities/session.entity';
import { withProxyMutationTransaction } from '../proxy/proxy-allocation-lock';
import type { SessionRuntimeAttemptService } from '../proxy/session-runtime-attempt.service';

export interface SessionLeaseToken { readonly sessionId: string; readonly ownerId: string; readonly claimedAt: Date; }
interface LocalLease { token: SessionLeaseToken; deadline: number; timer: ReturnType<typeof setTimeout>; }

/** Strict tracked-runtime admission. Expired claims are quarantine, not takeover permission. */
export class StrictSessionLease {
  private readonly leases = new Map<string, LocalLease>();
  private readonly quarantined = new Set<string>();
  private tail: Promise<unknown> = Promise.resolve();
  private lastClaimMs = 0;
  private renewing = false;
  constructor(private readonly repo: Repository<Session>, private readonly attempts: SessionRuntimeAttemptService,
    readonly ownerId: string, private readonly ttl: number, private readonly nodeUrl: string,
    private readonly fence: string, private readonly params: Record<string, unknown>,
    private readonly onLost: (ids: string[]) => void) {
    if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > 2_147_483_647) throw new Error('INVALID_SESSION_LEASE_TTL');
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work);
    this.tail = next.catch(() => undefined);
    return next;
  }
  private transaction<T>(work: (repo: Repository<Session>) => Promise<T>): Promise<T> {
    return withProxyMutationTransaction(this.repo.manager.connection, m => work(m.getRepository(Session)));
  }
  private expire(id: string, lease: LocalLease): void {
    if (this.leases.get(id) !== lease) return;
    clearTimeout(lease.timer);
    this.leases.delete(id);
    this.quarantined.add(id);
    this.onLost([id]);
  }
  private install(token: SessionLeaseToken, deadline: number): void {
    const old = this.leases.get(token.sessionId);
    if (old) clearTimeout(old.timer);
    const lease: LocalLease = { token, deadline, timer: setTimeout(() => this.expire(token.sessionId, lease), Math.max(0, Math.ceil(deadline - performance.now()))) };
    lease.timer.unref?.();
    this.leases.set(token.sessionId, lease);
    if (deadline <= performance.now()) this.expire(token.sessionId, lease);
  }
  capture(id: string): SessionLeaseToken | undefined {
    const lease = this.leases.get(id);
    return lease && lease.deadline > performance.now() ? lease.token : undefined;
  }
  owns(id: string): boolean { return !!this.capture(id); }
  ids(): string[] { return [...this.leases.keys()].filter(id => this.owns(id)); }
  private exact(token: SessionLeaseToken) {
    return { id:token.sessionId, nodeId:token.ownerId, claimedAt:token.claimedAt, leaseExpiresAt:MoreThan(new Date()) };
  }
  claim(id: string): Promise<boolean> {
    return this.serial(async () => {
      if (this.quarantined.has(id)) return false;
      const existing = this.leases.get(id);
      if (existing && !this.owns(id)) { this.expire(id, existing); return false; }
      // Time spent waiting on the lock is charged against the local deadline, conservatively.
      const deadline = performance.now() + this.ttl;
      let issued: SessionLeaseToken | undefined;
      const ok = await this.transaction(async repo => {
        const row = await repo.findOneBy({id});
        if (!row || !await this.attempts.participates(repo.manager,row)) return false;
        if (existing) {
          if (this.capture(id) !== existing.token || row.nodeId !== this.ownerId || row.claimedAt?.getTime() !== existing.token.claimedAt.getTime() || !row.leaseExpiresAt || row.leaseExpiresAt <= new Date()) return false;
          // Duplicate claims must not rotate the fence or extend the lease.
          return !(await this.attempts.hasOpen(repo.manager,id));
        }
        // Only the crash recovery service can clear an expired recorded claim.
        if (row.nodeId !== null || row.claimedAt !== null || row.leaseExpiresAt !== null || row.nodeUrl !== null) return false;
        if (!hasSafeCrashLineage(row, await repo.manager.getRepository(SessionRuntimeAttempt).findBy({sessionId:id}))) return false;
        const now = Date.now();
        const claimedAt = new Date(Math.max(now, this.lastClaimMs + 1));
        this.lastClaimMs = claimedAt.getTime();
        if (claimedAt.getTime() >= now + this.ttl || performance.now() >= deadline) return false;
        const result = await repo.createQueryBuilder().update(Session)
          .set({nodeId:this.ownerId,claimedAt,leaseExpiresAt:new Date(now+this.ttl),nodeUrl:this.nodeUrl || null})
          .where({id,nodeId:IsNull(),claimedAt:IsNull(),leaseExpiresAt:IsNull()}).andWhere(this.fence,this.params).execute();
        if (result.affected !== 1) return false;
        issued = Object.freeze({sessionId:id,ownerId:this.ownerId,claimedAt});
        return true;
      });
      if (ok && issued) this.install(issued,deadline);
      return ok && this.owns(id);
    });
  }
  async renew(isLive: (id: string) => boolean): Promise<void> {
    if (this.renewing) return;
    this.renewing = true;
    try {
      await this.serial(async () => {
        for (const [id, lease] of [...this.leases]) {
          if (this.capture(id) !== lease.token) { this.expire(id,lease); continue; }
          const deadline = performance.now() + this.ttl;
          const result = await this.transaction(async repo => {
            if (this.capture(id) !== lease.token) return 'lost';
            const row = await repo.findOneBy(this.exact(lease.token));
            if (!row) return 'lost';
            const query = repo.createQueryBuilder().update(Session).set({leaseExpiresAt:new Date(Date.now()+this.ttl)}).where(this.exact(lease.token));
            if (!isLive(id)) query.andWhere(`NOT (${this.fence})`,this.params);
            return (await query.execute()).affected === 1 ? 'renewed' : 'unchanged';
          });
          // An expiry timer may have fired during the database call. Never resurrect a lost token.
          if (this.capture(id) !== lease.token || result === 'lost') this.expire(id,lease);
          else if (result === 'renewed') this.install(lease.token,deadline);
        }
      });
    } finally { this.renewing = false; }
  }
  release(id: string, drain=false): Promise<void> {
    const token = this.capture(id);
    if (!token) return Promise.resolve();
    return this.serial(async () => {
      if (this.capture(id) !== token) return;
      const affected = await this.transaction(async repo => (await repo.createQueryBuilder().update(Session)
        .set({nodeId:null,claimedAt:null,leaseExpiresAt:null,nodeUrl:null,
          ...(drain?{status:()=>`CASE WHEN "status" IN ('ready','initializing','authenticating','qr_ready','action_required') THEN '${SessionStatus.DISCONNECTED}' ELSE "status" END`}:{})}).where(this.exact(token)).andWhere(this.fence,this.params).execute()).affected);
      const lease = this.leases.get(id);
      if (affected === 1 && lease?.token === token) { clearTimeout(lease.timer); this.leases.delete(id); }
    });
  }
  async releaseAll(drain=false): Promise<void> {
    const results=await Promise.allSettled(this.ids().map(id=>this.release(id,drain)));
    if(results.some(result=>result.status==='rejected') || (drain&&this.ids().length))
      throw new Error('SESSION_RELEASE_INCOMPLETE');
  }
  /** Exact claim captured at enqueue, not when a delayed status callback finally runs. */
  async writeStatus(token: SessionLeaseToken | undefined, patch: Parameters<Repository<Session>['update']>[1], disconnected: boolean): Promise<boolean> {
    if (!token || this.capture(token.sessionId) !== token) return false;
    const affected = await this.transaction(async repo => {
      if (this.capture(token.sessionId) !== token) return 0;
      return (await repo.update({...this.exact(token), ...(!disconnected ? {lifecycleIntent:'RUN' as const} : {})},patch)).affected;
    });
    return affected === 1 && this.capture(token.sessionId) === token;
  }
}
