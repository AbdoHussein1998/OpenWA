import { MigrationInterface, QueryRunner } from 'typeorm';
export class AddSessionRestarts1798048000000 implements MigrationInterface {
  async up(r: QueryRunner) {
    await r.query(`CREATE TABLE IF NOT EXISTS session_restart_operations (
 "requestId" varchar PRIMARY KEY NOT NULL, "sessionId" varchar NOT NULL, "activeSession" varchar,
 "actor" varchar NOT NULL, "revision" varchar NOT NULL, "predecessor" varchar NOT NULL,
 "owner" varchar NOT NULL, "generation" integer NOT NULL, "version" integer NOT NULL,
 "startedAt" bigint NOT NULL, "state" varchar NOT NULL, "reason" varchar, "replacement" varchar, "finishedAt" bigint)`);
    await r.query('CREATE UNIQUE INDEX IF NOT EXISTS "UQ_restart_active" ON session_restart_operations ("activeSession")');
    await r.query('CREATE INDEX IF NOT EXISTS "IDX_restart_history" ON session_restart_operations ("sessionId","startedAt")');
  }
  async down(r: QueryRunner) {
    await r.query('DROP TABLE session_restart_operations');
  }
}
