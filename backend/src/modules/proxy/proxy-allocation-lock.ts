import { AsyncLocalStorage } from 'node:async_hooks';
import type { DataSource, EntityManager } from 'typeorm';

// Distinct from POSTGRES_BOOT_MIGRATION_LOCK_KEYS. Stable across releases and replicas.
export const PROXY_ALLOCATION_LOCK_KEYS: readonly [number, number] = [0x4f5741, 0x70727879];
const activeManagers = new AsyncLocalStorage<{ manager: EntityManager; active: boolean }>();

export function assertProxyMutationTransaction(manager: EntityManager): void {
  const scope = activeManagers.getStore();
  if (!scope?.active || scope.manager !== manager) throw new Error('PROXY_ALLOCATION_LOCK_REQUIRED');
}

async function invokeWork<T>(manager: EntityManager, work: (manager: EntityManager) => Promise<T>): Promise<T> {
  const scope = { manager, active: true };
  try { return await activeManagers.run(scope, () => work(manager)); }
  finally { scope.active = false; }
}

const activeSources = new AsyncLocalStorage<ReadonlySet<DataSource>>();
const sqliteQueues = new WeakMap<DataSource, Promise<void>>();
const SQLITE_ATTEMPTS = 3;

function isSqliteBusy(error: unknown): boolean {
  const e = error as { code?: string; driverError?: { code?: string } } | null;
  const code = e?.driverError?.code ?? e?.code;
  return typeof code === 'string' && (code === 'SQLITE_BUSY' || code.startsWith('SQLITE_BUSY_'));
}

/**
 * Lock order: maintenance admission (caller) -> this lock -> proxy rows by ID ->
 * session rows by ID -> operations/jobs. Callback must use ONLY the supplied manager,
 * perform DB work only, and never invoke this helper recursively or launch engines.
 * No callback/commit retry: an ambiguous commit must never be replayed automatically.
 * SQLite callers share the one TypeORM connection; this queue serializes participating
 * writers in-process, while the singleton first write serializes distinct connections/processes.
 * Session creation/deletion participate while proxy features are enabled; restore is still gated.
 * Other same-connection transaction entry points and mixed-version/flag replicas must be audited
 * before enabling managed mutations (Phase 9/12).
 */
export async function withProxyMutationTransaction<T>(
  source: DataSource, work: (manager: EntityManager) => Promise<T>,
): Promise<T> {
  const inherited = activeSources.getStore();
  if (inherited?.has(source)) throw new Error('PROXY_NESTED_TRANSACTION');
  return activeSources.run(new Set([...(inherited ?? []), source]), async () => {
    if (source.options.type === 'postgres') {
      return source.transaction('READ COMMITTED', async manager => {
        await manager.query('SELECT pg_advisory_xact_lock($1, $2)', [...PROXY_ALLOCATION_LOCK_KEYS]);
        return invokeWork(manager, work);
      });
    }
    if (source.options.type !== 'better-sqlite3') throw new Error('PROXY_DATABASE_UNSUPPORTED');
    const previous = sqliteQueues.get(source) ?? Promise.resolve();
    let unlock!: () => void;
    const current = new Promise<void>(resolve => { unlock = resolve; });
    const tail = previous.then(() => current);
    sqliteQueues.set(source, tail);
    await previous;
    try {
      for (let attempt = 0; ; attempt++) {
        const runner = source.createQueryRunner();
        let owned = false;
        let enteredCallback = false;
        try {
          if (runner.isTransactionActive) throw new Error('PROXY_NESTED_TRANSACTION');
          owned = true;
          await runner.startTransaction();
          // First statement is a write, not a deferred read followed by a lock upgrade.
          await runner.query('UPDATE "proxy_allocation_lock" SET "id" = "id" WHERE "id" = 1');
          const rows = await runner.query('SELECT "id" FROM "proxy_allocation_lock" WHERE "id" = 1');
          if (rows.length !== 1) throw new Error('PROXY_ALLOCATION_LOCK_MISSING');
          enteredCallback = true;
          const result = await invokeWork(runner.manager, work);
          await runner.commitTransaction();
          owned = false;
          return result;
        } catch (error) {
          if (owned && runner.isTransactionActive) await runner.rollbackTransaction();
          if (enteredCallback || !isSqliteBusy(error) || attempt + 1 >= SQLITE_ATTEMPTS) throw error;
        } finally {
          // better-sqlite3's runner is shared; don't release someone else's active transaction.
          if (!runner.isTransactionActive) await runner.release();
        }
        await new Promise<void>(resolve => setTimeout(resolve, 25 * (attempt + 1)));
      }
    } finally {
      unlock();
      if (sqliteQueues.get(source) === tail) sqliteQueues.delete(source);
    }
  });
}
