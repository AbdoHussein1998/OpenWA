import { createRequire } from 'node:module';
import { auditSqliteProxySchema } from './proxy-schema-audit';

/** Explicit file path only; no env defaults, no migrations, no synchronize, no database creation. */
function main(): void {
  const [filename,...extra] = process.argv.slice(2);
  if (!filename || filename === ':memory:' || extra.length) throw new Error('SCHEMA_AUDIT_PATH_REQUIRED');
  const Driver = createRequire(__filename)('better-sqlite3') as new (path: string, options: {readonly: boolean; fileMustExist: boolean}) => {
    prepare(sql: string): {all(): Record<string,unknown>[]}; exec(sql: string): void; close(): void;
  };
  const db = new Driver(filename,{readonly:true,fileMustExist:true});
  try {
    db.exec('BEGIN');
    try {
      const issues = auditSqliteProxySchema({all: sql=>db.prepare(sql).all()});
      console.log(JSON.stringify({scope:'sqlite-managed-proxy-catalog',issues,passed:issues.length===0},null,2));
      if (issues.length) process.exitCode=1;
    } finally { db.exec('ROLLBACK'); }
  } finally { db.close(); }
}
if (require.main===module) {
  try { main(); } catch { console.error('PROXY_SCHEMA_AUDIT_FAILED'); process.exitCode=1; }
}
