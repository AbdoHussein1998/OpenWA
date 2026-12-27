/**
 * Data-connection-only column type helper for monotonic log row cursors.
 * PostgreSQL uses 64-bit `bigint` (`BIGSERIAL`); SQLite requires `integer`
 * for `PRIMARY KEY AUTOINCREMENT` (which is already a 64-bit signed rowid).
 */
export const logRowIdColumnType = (): 'bigint' | 'integer' =>
  process.env.DATABASE_TYPE === 'postgres' ? 'bigint' : 'integer';
