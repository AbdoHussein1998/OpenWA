import type { DataSource, QueryRunner } from 'typeorm';

export type LogSqlRunner = Pick<DataSource | QueryRunner, 'query'>;

export function isPostgresDataSource(ds: DataSource): boolean {
  return ds.options.type === 'postgres';
}

export function pgSchemaName(ds: DataSource): string {
  const options = ds.options as { schema?: string };
  const raw = options.schema?.trim() || 'public';
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(raw) || /^pg_/i.test(raw)) {
    throw new Error('invalid_postgres_schema');
  }
  return raw;
}

export function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)) {
    throw new Error('invalid_sql_identifier');
  }
  return `"${name}"`;
}

/** Rewrite `?` placeholders to PostgreSQL `$1, $2, ...` while leaving SQLite untouched. */
export function bindPlaceholders(sql: string, pg: boolean): string {
  if (!pg) return sql;
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

export function sqlBool(value: boolean, pg: boolean): boolean | number {
  return pg ? value : value ? 1 : 0;
}

export function fromSqlBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

export function fromSqlNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function fromSqlJson<T>(value: unknown): T {
  if (typeof value === 'string') return JSON.parse(value) as T;
  return value as T;
}

export function toSqlDate(value: Date | null, pg: boolean): Date | string | null {
  if (!value) return null;
  return pg ? value : value.toISOString();
}

export async function runLogQuery<T = unknown[]>(
  runner: LogSqlRunner,
  pg: boolean,
  sql: string,
  params: unknown[] = [],
): Promise<T> {
  return (await runner.query(bindPlaceholders(sql, pg), params)) as T;
}
