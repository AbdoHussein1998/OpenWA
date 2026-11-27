import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Repair adoption paths that already had the column when AddPrimaryAdminApiKey ran. */
export class EnsurePrimaryAdminIndex1794877200000 implements MigrationInterface {
  name = 'EnsurePrimaryAdminIndex1794877200000';
  async up(q: QueryRunner): Promise<void> {
    if (q.connection.options.type !== 'better-sqlite3' || !q.isTransactionActive) throw new Error('PRIMARY_ADMIN_INDEX_REQUIRES_SQLITE_TRANSACTION');
    if (!await q.hasColumn('api_keys', 'isPrimaryAdminKey')) throw new Error('PRIMARY_ADMIN_COLUMN_MISSING');
    await q.query('CREATE INDEX IF NOT EXISTS "IDX_api_keys_isPrimaryAdminKey" ON "api_keys" ("isPrimaryAdminKey")');
    const indexes = await q.query('PRAGMA index_list("api_keys")') as { name: string; unique: number; partial: number }[];
    const index = indexes.find(row => row.name === 'IDX_api_keys_isPrimaryAdminKey');
    const columns = await q.query('PRAGMA index_info("IDX_api_keys_isPrimaryAdminKey")') as { name: string }[];
    if (!index || index.unique !== 0 || index.partial !== 0 || columns.length !== 1 || columns[0].name !== 'isPrimaryAdminKey') {
      throw new Error('PRIMARY_ADMIN_INDEX_CONFLICT');
    }
  }
  async down(): Promise<void> {
    // The index may predate this repair; removing it would undo an older migration.
    throw new Error('PRIMARY_ADMIN_INDEX_REPAIR_FORWARD_ONLY');
  }
}
