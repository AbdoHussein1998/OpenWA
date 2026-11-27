import { readdirSync } from 'fs';
import { extname, join } from 'path';

/** Only timestamped migration files, in the executing build's language. Never import specs. */
export function loadMigrationFiles(connection: 'data' | 'main', root = __dirname, extension = extname(__filename)): string[] {
  if (extension !== '.ts' && extension !== '.js') throw new Error('MIGRATION_EXTENSION_UNSUPPORTED');
  const dir = join(root, connection === 'data' ? 'migrations' : 'migrations-main');
  const pattern = /^\d{13}-[A-Za-z][A-Za-z0-9]*$/;
  const files = readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && extname(entry.name) === extension && pattern.test(entry.name.slice(0, -extension.length)))
    .map(entry => entry.name).sort();
  if (!files.length) throw new Error('MIGRATION_CHAIN_EMPTY');
  if (new Set(files.map(file => file.slice(0, 13))).size !== files.length) throw new Error('MIGRATION_TIMESTAMP_DUPLICATE');
  return files.map(file => join(dir, file).replace(/\\/g, '/'));
}
