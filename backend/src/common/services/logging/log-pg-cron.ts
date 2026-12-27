import type { DataSource } from 'typeorm';
import { isPostgresDataSource, pgSchemaName, quoteIdent } from './log-sql.helper';
import type { DbLogRetentionSettings } from './logging-settings';

export interface PgCronStatus {
  mode: 'pg_cron' | 'rolling-delete';
  available: boolean;
  registered: boolean;
  jobName: string | null;
  schedule: string | null;
  error: string | null;
}

// Ensures PostgreSQL `pg_cron` executes a full `TRUNCATE` of the logging tables
// every 6 months (default cron `0 0 1 */6 *`). Fails closed gracefully to
// `rolling-delete` when running SQLite or an external PostgreSQL without `pg_cron`.
export async function ensureLogPgCronJob(
  dataSource: DataSource,
  settings: DbLogRetentionSettings,
): Promise<PgCronStatus> {
  if (!isPostgresDataSource(dataSource) || !settings.pgCronEnabled) {
    return { mode: 'rolling-delete', available: false, registered: false, jobName: null, schedule: null, error: null };
  }

  try {
    const extCheck = (await dataSource.query(
      `SELECT installed_version FROM pg_available_extensions WHERE name = 'pg_cron'`,
    )) as Array<{ installed_version: string | null }>;
    if (!extCheck.length) {
      return {
        mode: 'rolling-delete',
        available: false,
        registered: false,
        jobName: null,
        schedule: null,
        error: 'pg_cron_not_installed',
      };
    }

    const preload = (await dataSource.query(`SHOW shared_preload_libraries`)) as Array<{
      shared_preload_libraries: string;
    }>;
    const libraries = preload[0]?.shared_preload_libraries ?? '';
    if (!libraries.split(',').map(s => s.trim()).includes('pg_cron')) {
      return {
        mode: 'rolling-delete',
        available: false,
        registered: false,
        jobName: null,
        schedule: null,
        error: 'pg_cron_not_preloaded',
      };
    }

    await dataSource.query('CREATE EXTENSION IF NOT EXISTS pg_cron');

    const schema = quoteIdent(pgSchemaName(dataSource));
    const tables = [
      'log_incident_links',
      'log_incidents',
      'log_incident_evidence',
      'log_incident_scopes',
      'log_events',
      'log_archives',
    ]
      .map(name => `${schema}.${quoteIdent(name)}`)
      .join(', ');
    const projectionTable = `${schema}.${quoteIdent('log_incident_projection')}`;
    const command = `TRUNCATE TABLE ${tables} RESTART IDENTITY; UPDATE ${projectionTable} SET "cursor" = 0, "lostRows" = 0 WHERE "id" = 1;`;

    // Idempotently replace the job if schedule or command changed.
    const existing = (await dataSource.query(
      `SELECT jobid, schedule, command FROM cron.job WHERE jobname = $1`,
      [settings.pgCronJobName],
    )) as Array<{ jobid: number | string; schedule: string; command: string }>;
    const current = existing[0];
    if (current && current.schedule === settings.pgCronSchedule && current.command === command) {
      return {
        mode: 'pg_cron',
        available: true,
        registered: true,
        jobName: settings.pgCronJobName,
        schedule: settings.pgCronSchedule,
        error: null,
      };
    }
    if (current) {
      await dataSource.query(`SELECT cron.unschedule($1)`, [Number(current.jobid)]);
    }
    await dataSource.query(`SELECT cron.schedule($1, $2, $3)`, [
      settings.pgCronJobName,
      settings.pgCronSchedule,
      command,
    ]);

    return {
      mode: 'pg_cron',
      available: true,
      registered: true,
      jobName: settings.pgCronJobName,
      schedule: settings.pgCronSchedule,
      error: null,
    };
  } catch (error) {
    return {
      mode: 'rolling-delete',
      available: false,
      registered: false,
      jobName: null,
      schedule: null,
      error: error instanceof Error ? error.message.slice(0, 120) : 'pg_cron_setup_failed',
    };
  }
}
