import { MigrationInterface, QueryRunner } from 'typeorm';
export class AddChatHistoryControls1798043600000 implements MigrationInterface {
  async up(r: QueryRunner) {
    await r.query(`CREATE TABLE IF NOT EXISTS "chat_history_attempts" (
      "id" varchar PRIMARY KEY NOT NULL, "sessionId" varchar NOT NULL,
      "actor" varchar NOT NULL, "chat" varchar NOT NULL, "action" varchar NOT NULL,
      "outcome" varchar NOT NULL, "active" varchar, "cursor" varchar,
      "started" bigint NOT NULL, "expires" bigint NOT NULL,
      "depth" integer NOT NULL DEFAULT 0, "returned" integer NOT NULL DEFAULT 0)`);
    await r.query('CREATE UNIQUE INDEX IF NOT EXISTS "UQ_history_active" ON "chat_history_attempts" ("active")');
    await r.query(
      'CREATE INDEX IF NOT EXISTS "IDX_history_session" ON "chat_history_attempts" ("sessionId","started")',
    );
    await r.query('CREATE INDEX IF NOT EXISTS "IDX_history_expiry" ON "chat_history_attempts" ("started")');
  }
  async down(r: QueryRunner) {
    await r.query('DROP TABLE "chat_history_attempts"');
  }
}
