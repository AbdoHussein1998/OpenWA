import { DataSource } from 'typeorm';
import { loadMigrationFiles } from './migration-files';
import { loadCliEnv } from './load-cli-env';
import { sqliteDataMainPathCollision } from '../config/env.validation';
import { MAIN_ENTITIES } from './main-entities';

// Load environment variables with the app's precedence (mirrors data-source.ts / main.ts).
loadCliEnv();

// The TypeORM CLI does not run ConfigModule's validate(). Reject a SQLite data/main
// database path collision for either migration entry point.
const sqlitePathCollision = sqliteDataMainPathCollision(process.env);
if (sqlitePathCollision) {
  throw new Error(sqlitePathCollision);
}

/**
 * Standalone TypeORM CLI DataSource for the MAIN connection (auth, audit, team leader/agents).
 *
 * Mirrors the runtime main connection in app.module.ts: SQLite database path,
 * entity classes, and the dedicated main migrations. The CLI always disables
 * synchronize because schema changes are managed through migrations.
 *
 * Usage: npm run migration:run:main (dev) / migration:run:main:prod (compiled).
 */
const mainDataSource = new DataSource({
  type: 'better-sqlite3',
  // MAIN_DATABASE_NAME must match the runtime main database path.
  database: process.env.MAIN_DATABASE_NAME || './data/main.sqlite',
  entities: MAIN_ENTITIES,
  migrations: loadMigrationFiles('main'),
  synchronize: false,
  logging: process.env.DATABASE_LOGGING === 'true',
});

export default mainDataSource;
