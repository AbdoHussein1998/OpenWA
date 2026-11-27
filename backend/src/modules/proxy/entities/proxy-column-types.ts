/** New proxy IDs use native UUID on PostgreSQL, varchar on SQLite. Historical session IDs remain varchar. */
export const proxyIdColumnType = (): 'uuid' | 'varchar' =>
  process.env.DATABASE_TYPE === 'postgres' ? 'uuid' : 'varchar';
