import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds operational logging, spool checkpoint, incident projection, and archive metadata
 * tables to the shared `data` database (PostgreSQL and SQLite), replacing the standalone
 * `application-logs.sqlite` sidecar and filesystem-only cold archive catalog.
 *
 * Hand-authored and idempotent across both dialects, matching `CreateStatusUpdates` and
 * `AddManagedProxyFoundation`. Column names are camelCase to match `Session`, `Message`,
 * and `StatusUpdate`.
 */
export class AddApplicationLoggingTables1798040000000 implements MigrationInterface {
  name = 'AddApplicationLoggingTables1798040000000';

  async up(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) {
      throw new Error('LOGGING_MIGRATION_REQUIRES_TRANSACTION');
    }
    const pg = runner.dataSource.options.type === 'postgres';
    const rowId = pg
      ? '"rowId" BIGSERIAL PRIMARY KEY NOT NULL'
      : '"rowId" integer PRIMARY KEY AUTOINCREMENT NOT NULL';
    const boolFalse = pg ? 'false' : '0';
    const dateCol = pg ? 'timestamp' : 'text';

    if (!(await runner.hasTable('log_events'))) {
      await runner.query(`CREATE TABLE "log_events" (
        ${rowId},
        "eventId" varchar(160) NOT NULL,
        "ts" bigint NOT NULL,
        "bootId" varchar(160) NOT NULL,
        "sequenceNo" integer NOT NULL,
        "level" varchar(16) NOT NULL,
        "component" varchar(160),
        "eventType" varchar(160),
        "sessionId" varchar(160),
        "incidentId" varchar(160),
        "correlationId" varchar(160),
        "requestId" varchar(160),
        "operationId" varchar(160),
        "engineGenerationId" varchar(160),
        "connectionAttemptId" varchar(160),
        "browserInstanceId" varchar(160),
        "providerId" varchar(160),
        "proxyId" varchar(160),
        "jobId" varchar(160),
        "installationId" varchar(160),
        "errorCode" varchar(160),
        "status" varchar(32),
        "record" text NOT NULL
      )`);
      await runner.query('CREATE UNIQUE INDEX "UQ_log_events_eventId" ON "log_events" ("eventId")');
      await runner.query('CREATE INDEX "IDX_log_events_time" ON "log_events" ("ts", "bootId", "sequenceNo", "eventId")');
      await runner.query('CREATE INDEX "IDX_log_events_sessionId_ts" ON "log_events" ("sessionId", "ts")');
      await runner.query('CREATE INDEX "IDX_log_events_incidentId_ts" ON "log_events" ("incidentId", "ts")');
      await runner.query('CREATE INDEX "IDX_log_events_correlationId_ts" ON "log_events" ("correlationId", "ts")');
      await runner.query('CREATE INDEX "IDX_log_events_requestId_ts" ON "log_events" ("requestId", "ts")');
      await runner.query('CREATE INDEX "IDX_log_events_level_ts" ON "log_events" ("level", "ts")');
      await runner.query('CREATE INDEX "IDX_log_events_component_ts" ON "log_events" ("component", "ts")');
    }

    if (!(await runner.hasTable('log_ingestion_checkpoints'))) {
      await runner.query(`CREATE TABLE "log_ingestion_checkpoints" (
        "sourceKey" varchar(255) PRIMARY KEY NOT NULL,
        "day" varchar(10) NOT NULL,
        "byteOffset" bigint NOT NULL DEFAULT 0,
        "discarding" boolean NOT NULL DEFAULT ${boolFalse},
        "invalidCount" integer NOT NULL DEFAULT 0,
        "identity" varchar(160) NOT NULL DEFAULT '',
        "complete" boolean NOT NULL DEFAULT ${boolFalse},
        "updatedAt" ${dateCol}
      )`);
      await runner.query('CREATE INDEX "IDX_log_ingestion_checkpoints_day" ON "log_ingestion_checkpoints" ("day")');
    }

    if (!(await runner.hasTable('log_incident_projection'))) {
      await runner.query(`CREATE TABLE "log_incident_projection" (
        "id" integer PRIMARY KEY NOT NULL,
        "cursor" bigint NOT NULL DEFAULT 0,
        "lostRows" bigint NOT NULL DEFAULT 0
      )`);
      await runner.query(
        'INSERT INTO "log_incident_projection" ("id", "cursor", "lostRows") VALUES (1, 0, 0) ON CONFLICT ("id") DO NOTHING',
      );
    }

    if (!(await runner.hasTable('log_incident_scopes'))) {
      await runner.query(`CREATE TABLE "log_incident_scopes" (
        "scope" varchar(64) PRIMARY KEY NOT NULL,
        "lastTs" bigint NOT NULL,
        "evidenceCount" integer NOT NULL DEFAULT 0,
        "overflow" boolean NOT NULL DEFAULT ${boolFalse}
      )`);
      await runner.query('CREATE INDEX "IDX_log_incident_scopes_lastTs" ON "log_incident_scopes" ("lastTs")');
    }

    if (!(await runner.hasTable('log_incident_evidence'))) {
      await runner.query(`CREATE TABLE "log_incident_evidence" (
        "scope" varchar(64) NOT NULL,
        "eventId" varchar(160) NOT NULL,
        "ts" bigint NOT NULL,
        "bootId" varchar(160) NOT NULL,
        "seq" integer NOT NULL DEFAULT 0,
        "evidence" text NOT NULL,
        PRIMARY KEY ("scope", "eventId")
      )`);
      await runner.query(
        'CREATE INDEX "IDX_log_incident_evidence_order" ON "log_incident_evidence" ("scope", "ts", "bootId", "seq", "eventId")',
      );
    }

    if (!(await runner.hasTable('log_incidents'))) {
      await runner.query(`CREATE TABLE "log_incidents" (
        "incidentId" varchar(80) PRIMARY KEY NOT NULL,
        "scope" varchar(64) NOT NULL,
        "openedTs" bigint NOT NULL,
        "lastTs" bigint NOT NULL,
        "status" varchar(24) NOT NULL,
        "category" varchar(64) NOT NULL,
        "sessionId" varchar(160),
        "summary" text NOT NULL
      )`);
      await runner.query('CREATE INDEX "IDX_log_incidents_list_order" ON "log_incidents" ("openedTs", "incidentId")');
      await runner.query('CREATE INDEX "IDX_log_incidents_scope" ON "log_incidents" ("scope")');
      await runner.query('CREATE INDEX "IDX_log_incidents_sessionId_openedTs" ON "log_incidents" ("sessionId", "openedTs")');
      await runner.query('CREATE INDEX "IDX_log_incidents_status_openedTs" ON "log_incidents" ("status", "openedTs")');
    }

    if (!(await runner.hasTable('log_incident_links'))) {
      await runner.query(`CREATE TABLE "log_incident_links" (
        "incidentId" varchar(80) NOT NULL,
        "eventId" varchar(160) NOT NULL,
        "scope" varchar(64) NOT NULL,
        "ts" bigint NOT NULL,
        PRIMARY KEY ("incidentId", "eventId")
      )`);
      await runner.query('CREATE INDEX "IDX_log_incident_links_eventId" ON "log_incident_links" ("eventId")');
      await runner.query('CREATE INDEX "IDX_log_incident_links_scope" ON "log_incident_links" ("scope")');
    }

    if (!(await runner.hasTable('log_archives'))) {
      await runner.query(`CREATE TABLE "log_archives" (
        "id" varchar(36) PRIMARY KEY NOT NULL,
        "segmentKey" varchar(255) NOT NULL,
        "dateUtc" varchar(10) NOT NULL,
        "instanceId" varchar(160) NOT NULL,
        "status" varchar(24) NOT NULL DEFAULT 'complete',
        "sha256" varchar(64) NOT NULL,
        "entryCount" integer NOT NULL DEFAULT 0,
        "uncompressedBytes" bigint NOT NULL DEFAULT 0,
        "compressedBytes" bigint NOT NULL DEFAULT 0,
        "firstEventAt" ${dateCol},
        "lastEventAt" ${dateCol},
        "createdAt" ${dateCol} NOT NULL,
        "completedAt" ${dateCol}
      )`);
      await runner.query('CREATE UNIQUE INDEX "UQ_log_archives_segmentKey" ON "log_archives" ("segmentKey")');
      await runner.query('CREATE INDEX "IDX_log_archives_dateUtc" ON "log_archives" ("dateUtc")');
    }
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) {
      throw new Error('LOGGING_MIGRATION_REQUIRES_TRANSACTION');
    }
    for (const table of [
      'log_archives',
      'log_incident_links',
      'log_incidents',
      'log_incident_evidence',
      'log_incident_scopes',
      'log_incident_projection',
      'log_ingestion_checkpoints',
      'log_events',
    ]) {
      await runner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
  }
}
