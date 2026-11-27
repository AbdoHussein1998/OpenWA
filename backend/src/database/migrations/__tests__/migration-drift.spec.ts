import { DataSource } from 'typeorm';
import { readFileSync } from 'fs';
import { loadMigrationFiles } from '../../migration-files';
import { loadDataEntities } from '../../data-entities';
import { MAIN_ENTITIES } from '../../main-entities';
import { join } from 'path';

/**
 * Migration-chain vs entity-metadata drift gate.
 *
 * `migration:generate` diffs the entity metadata against a DataSource whose schema the migration
 * chain built. When the two drift, generate produces a spurious multi-table rebuild (the sqlite
 * column-type dialect split documented in CreateStatusUpdates' header) instead of a delta, so the
 * documented generate workflow becomes unusable and real drift hides inside the noise. Nothing
 * gated this: synchronize-built (dev/e2e) and chain-built (production) schemas could diverge
 * with every other test green, because nothing built the schema BOTH ways and compared.
 *
 * Each connection builds its FULL chain on an in-memory SQLite DataSource, then asks TypeORM's
 * schema builder what it would change to match the entity metadata (captured inside a transaction
 * that is rolled back, so nothing persists). The result is compared against a pinned snapshot of
 * the historical drift snapshot (intentionally not regenerated in Phase 18). This is the same harness the from-scratch boot e2e drives
 * (test/sqlite-chain-boot).
 */
async function driftStatements(ds: DataSource): Promise<string[]> {
  await ds.initialize();
  try {
    await ds.runMigrations({ transaction: 'all' });
    // log() is TypeORM's own dry run: it enables SQL memory on a fresh query runner, computes
    // every statement the sync WOULD run, and returns them without executing a single one.
    const builder = ds.driver.createSchemaBuilder() as unknown as {
      log: () => Promise<{ upQueries: { query: string }[] }>;
    };
    const { upQueries } = await builder.log();
    // The builder's own bookkeeping table is not drift.
    return upQueries.map(q => q.query).filter(sql => !/typeorm_metadata/i.test(sql));
  } finally {
    await ds.destroy().catch(() => undefined);
  }
}

/**
 * The drift the chain carries today, pinned VERBATIM rather than classified by statement shape.
 *
 * Shape classification cannot work here. On SQLite the schema builder resolves a column change by
 * rebuilding the whole table (CREATE temporary_X + INSERT + DROP + RENAME, plus every index on it),
 * and it emits a bare CREATE INDEX for a new index. Those are the same statement shapes the KNOWN
 * drift produces, so any filter broad enough to pass the known set also passes a new column and a
 * new index: exactly the drift this gate exists to catch. Comparing the full statement text does
 * not have that blind spot, because a new column changes the CREATE TABLE body and a new index adds
 * a statement that is not in the snapshot.
 *
 * The original snapshot included cosmetic drift; it predates later entities and migration-owned constraints: the baseline migration created dated columns as 'datetime'
 * while the entities declare dateColumnType() = 'text' on SQLite (both TEXT affinity, so the data is
 * identical), plus index-NAME differences where TypeORM's auto-generated hash names differ from the
 * migration-declared ones. Do not run generated rebuild SQL: it may remove migration-owned constraints.
 *
 * WHEN THIS FAILS: read the diff before touching the snapshot. Unexpected statements may indicate missing schema or deliberate migration-owned
 * constraints absent from TypeORM metadata. Classify each before proposing DDL. Regenerate the snapshot only when you have deliberately changed the known drift, for
 * example by landing a normalizing migration, and expect the count to go DOWN when you do.
 */
const KNOWN = JSON.parse(readFileSync(join(__dirname, '__fixtures__/known-migration-drift.json'), 'utf8')) as {
  data: string[];
  main: string[];
};

/** Statement text to how many times it appears. The chain emits some statements more than once. */
const tally = (statements: string[]): Map<string, number> =>
  statements.reduce((counts, sql) => counts.set(sql, (counts.get(sql) ?? 0) + 1), new Map<string, number>());

/**
 * Compared as a MULTISET, not a set. 32 of the 95 data statements are repeats (the rebuild cycle
 * drops and recreates the same index on more than one table pass), so a set comparison would pass a
 * change that only alters HOW MANY times a statement is emitted: one rebuild pass appearing or
 * disappearing leaves the distinct-statement list identical. Counting catches that.
 */
const expectDriftMatchesSnapshot = (actual: string[], known: string[]): void => {
  // A snapshot that lost its contents would make any comparison vacuous, so require it to hold the
  // drift we know is there before comparing against it.
  expect(known.length).toBeGreaterThan(0);
  const actualCounts = tally(actual);
  const knownCounts = tally(known);
  const describe = (sql: string, from: number, to: number): string => `${from} -> ${to}  ${sql}`;
  const unexpected: string[] = [];
  const missing: string[] = [];
  for (const sql of new Set([...actualCounts.keys(), ...knownCounts.keys()])) {
    const got = actualCounts.get(sql) ?? 0;
    const want = knownCounts.get(sql) ?? 0;
    if (got > want) unexpected.push(describe(sql, want, got));
    if (got < want) missing.push(describe(sql, want, got));
  }
  expect({ unexpected, missing }).toEqual({ unexpected: [], missing: [] });
};

const dataConnection = (): DataSource =>
  new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: loadDataEntities(),
    migrations: loadMigrationFiles('data'),
  });

const mainConnection = (): DataSource =>
  new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: MAIN_ENTITIES,
    migrations: loadMigrationFiles('main'),
  });

// Run in a SQLite-configured test process; data column decorators resolve DATABASE_TYPE on import.
(process.env.DATABASE_TYPE === 'postgres' ? describe.skip : describe)('migration chain matches entity metadata (drift gate)', () => {
  it('data connection: drift is EXACTLY the pinned set (a new column or index fails)', async () => {
    expectDriftMatchesSnapshot(await driftStatements(dataConnection()), KNOWN.data);
  }, 60_000);

  it('main connection: drift is EXACTLY the pinned set (a new column or index fails)', async () => {
    expectDriftMatchesSnapshot(await driftStatements(mainConnection()), KNOWN.main);
  }, 60_000);
});
