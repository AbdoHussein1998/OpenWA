import type { DataSource, QueryRunner } from 'typeorm';
import { classifyIncidentEvent, type IncidentEvidence } from './log-incident-classifier';
import { buildIncidentEpisodes, type Summary } from './log-incident.service';
import type { IncidentQuery } from './log-incident-query';
import type { IncidentLogSettings } from './logging-settings';
import { fromSqlBool, fromSqlJson, fromSqlNumber, isPostgresDataSource, runLogQuery, sqlBool } from './log-sql.helper';

/**
 * Derived incident projection backed by the shared `data` database (PostgreSQL / SQLite)
 * using the `log_incident_*` TypeORM entity tables.
 * Preserves the exact deterministic episode-building logic of `buildIncidentEpisodes`.
 */
export class LogDbIncidentService {
  constructor(
    private readonly dataSource: DataSource,
    readonly settings: IncidentLogSettings,
  ) {}

  private get pg(): boolean {
    return isPostgresDataSource(this.dataSource);
  }

  private async runTx<T>(fn: (runner: QueryRunner) => Promise<T>): Promise<T> {
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const result = await fn(runner);
      await runner.commitTransaction();
      return result;
    } catch (error) {
      await runner.rollbackTransaction().catch(() => undefined);
      throw error;
    } finally {
      await runner.release();
    }
  }

  async ensureProjectionRow(): Promise<void> {
    await runLogQuery(
      this.dataSource,
      this.pg,
      `INSERT INTO "log_incident_projection" ("id", "cursor", "lostRows") VALUES (1, 0, 0) ON CONFLICT ("id") DO NOTHING`,
    );
  }

  private async getState(runner: QueryRunner | DataSource): Promise<{ cursor: number; lostRows: number }> {
    const rows = await runLogQuery<Array<{ cursor: unknown; lostRows: unknown }>>(
      runner,
      this.pg,
      `SELECT "cursor", "lostRows" FROM "log_incident_projection" WHERE "id" = 1`,
    );
    if (!rows.length) {
      await runLogQuery(
        runner,
        this.pg,
        `INSERT INTO "log_incident_projection" ("id", "cursor", "lostRows") VALUES (1, 0, 0) ON CONFLICT ("id") DO NOTHING`,
      );
      return { cursor: 0, lostRows: 0 };
    }
    return { cursor: fromSqlNumber(rows[0].cursor), lostRows: fromSqlNumber(rows[0].lostRows) };
  }

  async project(): Promise<number> {
    if (!this.settings.enabled) return 0;
    const pg = this.pg;
    return this.runTx(async runner => {
      const state = await this.getState(runner);
      const rows = await runLogQuery<Array<{ rowId: unknown; ts: unknown; record: string }>>(
        runner,
        pg,
        `SELECT "rowId", "ts", "record" FROM "log_events" WHERE "rowId" > ? ORDER BY "rowId" ASC LIMIT 512`,
        [state.cursor],
      );
      if (!rows.length) return 0;

      const dirty = new Set<string>();
      for (const row of rows) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(row.record) as Record<string, unknown>;
        } catch {
          continue;
        }
        const events = classifyIncidentEvent(parsed, fromSqlNumber(row.ts));
        for (const e of events) {
          const scopes = await runLogQuery<Array<{ evidenceCount: unknown; overflow: unknown; lastTs: unknown }>>(
            runner,
            pg,
            `SELECT "evidenceCount", "overflow", "lastTs" FROM "log_incident_scopes" WHERE "scope" = ?`,
            [e.scope],
          );
          const scope = scopes[0];
          const count = scope ? fromSqlNumber(scope.evidenceCount) : 0;
          const overflow = scope ? fromSqlBool(scope.overflow) : false;
          if (scope && count >= this.settings.maxScopeEvidence) {
            const nextLastTs = Math.max(fromSqlNumber(scope.lastTs), e.ts);
            await runLogQuery(
              runner,
              pg,
              `UPDATE "log_incident_scopes" SET "overflow" = ?, "lastTs" = ? WHERE "scope" = ?`,
              [sqlBool(true, pg), nextLastTs, e.scope],
            );
            if (!overflow) dirty.add(e.scope);
            continue;
          }

          const existing = await runLogQuery<Array<{ one: unknown }>>(
            runner,
            pg,
            `SELECT 1 AS "one" FROM "log_incident_evidence" WHERE "scope" = ? AND "eventId" = ?`,
            [e.scope, e.eventId],
          );
          if (existing.length) continue;

          await runLogQuery(
            runner,
            pg,
            `INSERT INTO "log_incident_evidence" ("scope", "eventId", "ts", "bootId", "seq", "evidence") VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT ("scope", "eventId") DO NOTHING`,
            [e.scope, e.eventId, e.ts, e.bootId, e.sequence, JSON.stringify(e)],
          );

          if (!scope) {
            await runLogQuery(
              runner,
              pg,
              `INSERT INTO "log_incident_scopes" ("scope", "lastTs", "evidenceCount", "overflow") VALUES (?, ?, 1, ?) ON CONFLICT ("scope") DO NOTHING`,
              [e.scope, e.ts, sqlBool(false, pg)],
            );
          } else {
            const nextLastTs = Math.max(fromSqlNumber(scope.lastTs), e.ts);
            await runLogQuery(
              runner,
              pg,
              `UPDATE "log_incident_scopes" SET "lastTs" = ?, "evidenceCount" = "evidenceCount" + 1 WHERE "scope" = ?`,
              [nextLastTs, e.scope],
            );
          }
          dirty.add(e.scope);
        }
      }

      for (const scope of dirty) {
        await this.rebuildScope(runner, scope);
      }
      const nextCursor = fromSqlNumber(rows[rows.length - 1].rowId);
      await runLogQuery(
        runner,
        pg,
        `UPDATE "log_incident_projection" SET "cursor" = ? WHERE "id" = 1`,
        [nextCursor],
      );
      return rows.length;
    });
  }

  private async rebuildScope(runner: QueryRunner, scope: string): Promise<void> {
    const pg = this.pg;
    const scopeRows = await runLogQuery<Array<{ overflow: unknown }>>(
      runner,
      pg,
      `SELECT "overflow" FROM "log_incident_scopes" WHERE "scope" = ?`,
      [scope],
    );
    const overflow = scopeRows.length ? fromSqlBool(scopeRows[0].overflow) : false;
    const evidenceRows = await runLogQuery<Array<{ evidence: unknown }>>(
      runner,
      pg,
      `SELECT "evidence" FROM "log_incident_evidence" WHERE "scope" = ? ORDER BY "ts" ASC, "bootId" ASC, "seq" ASC, "eventId" ASC`,
      [scope],
    );
    const evidence = evidenceRows.map(r => fromSqlJson<IncidentEvidence>(r.evidence));

    await runLogQuery(runner, pg, `DELETE FROM "log_incident_links" WHERE "scope" = ?`, [scope]);
    await runLogQuery(runner, pg, `DELETE FROM "log_incidents" WHERE "scope" = ?`, [scope]);

    for (const ep of buildIncidentEpisodes(evidence, overflow)) {
      const s = ep.summary;
      await runLogQuery(
        runner,
        pg,
        `INSERT INTO "log_incidents" ("incidentId", "scope", "openedTs", "lastTs", "status", "category", "sessionId", "summary") VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [s.incidentId, scope, ep.started, ep.last, s.status, s.category, s.sessionId ?? null, JSON.stringify(s)],
      );
      for (const e of ep.evidence) {
        await runLogQuery(
          runner,
          pg,
          `INSERT INTO "log_incident_links" ("incidentId", "eventId", "scope", "ts") VALUES (?, ?, ?, ?) ON CONFLICT ("incidentId", "eventId") DO NOTHING`,
          [s.incidentId, e.eventId, scope, e.ts],
        );
      }
    }
  }

  /** Record rows lost before projection inside the same transaction as retention pruning. */
  async notePrunedRows(runner: QueryRunner, cutoffMs: number): Promise<void> {
    if (!this.settings.enabled) return;
    const pg = this.pg;
    const state = await this.getState(runner);
    const rows = await runLogQuery<Array<{ n: unknown }>>(
      runner,
      pg,
      `SELECT COUNT(*) AS "n" FROM (SELECT "rowId" FROM "log_events" WHERE "ts" < ? ORDER BY "rowId" ASC LIMIT 5000) AS "exp" WHERE "exp"."rowId" > ?`,
      [cutoffMs, state.cursor],
    );
    const lost = fromSqlNumber(rows[0]?.n);
    if (lost > 0) {
      await runLogQuery(
        runner,
        pg,
        `UPDATE "log_incident_projection" SET "lostRows" = "lostRows" + ? WHERE "id" = 1`,
        [lost],
      );
    }
  }

  async prune(now = Date.now()): Promise<number> {
    const cutoff = now - this.settings.retentionDays * 86_400_000;
    const pg = this.pg;
    return this.runTx(async runner => {
      const scopes = await runLogQuery<Array<{ scope: string }>>(
        runner,
        pg,
        `SELECT "scope" FROM "log_incident_scopes" WHERE "lastTs" < ? LIMIT 16`,
        [cutoff],
      );
      for (const { scope } of scopes) {
        await runLogQuery(runner, pg, `DELETE FROM "log_incident_links" WHERE "scope" = ?`, [scope]);
        await runLogQuery(runner, pg, `DELETE FROM "log_incidents" WHERE "scope" = ?`, [scope]);
        await runLogQuery(runner, pg, `DELETE FROM "log_incident_evidence" WHERE "scope" = ?`, [scope]);
        await runLogQuery(runner, pg, `DELETE FROM "log_incident_scopes" WHERE "scope" = ?`, [scope]);
      }
      return scopes.length;
    });
  }

  async status() {
    const pg = this.pg;
    const state = await this.getState(this.dataSource);
    const latestRows = await runLogQuery<Array<{ n: unknown }>>(
      this.dataSource,
      pg,
      `SELECT COALESCE(MAX("rowId"), 0) AS "n" FROM "log_events"`,
    );
    const overflowRows = await runLogQuery<Array<{ n: unknown }>>(
      this.dataSource,
      pg,
      `SELECT COUNT(*) AS "n" FROM "log_incident_scopes" WHERE "overflow" = ?`,
      [sqlBool(true, pg)],
    );
    const latestRowId = fromSqlNumber(latestRows[0]?.n);
    return {
      enabled: this.settings.enabled,
      cursor: state.cursor,
      latestRowId,
      projectionPending: latestRowId > state.cursor,
      lostRows: state.lostRows,
      overflowScopes: fromSqlNumber(overflowRows[0]?.n),
      retentionDays: this.settings.retentionDays,
    };
  }

  async list(q: IncidentQuery, now = Date.now()) {
    const pg = this.pg;
    const args: unknown[] = [now - this.settings.retentionDays * 86_400_000];
    const where: string[] = ['"lastTs" >= ?'];
    for (const [column, value] of [
      ['"status"', q.status],
      ['"category"', q.category],
      ['"sessionId"', q.sessionId],
    ] as const) {
      if (value) {
        where.push(`${column} = ?`);
        args.push(value);
      }
    }
    if (q.cursor) {
      where.push('("openedTs", "incidentId") < (?, ?)');
      args.push(q.cursor[0], q.cursor[1]);
    }
    args.push(q.limit + 1);
    const rows = await runLogQuery<Array<{ summary: unknown; openedTs: unknown; incidentId: string }>>(
      this.dataSource,
      pg,
      `SELECT "summary", "openedTs", "incidentId" FROM "log_incidents" WHERE ${where.join(' AND ')} ORDER BY "openedTs" DESC, "incidentId" DESC LIMIT ?`,
      args,
    );
    const selected = rows.slice(0, q.limit);
    const last = selected[selected.length - 1];
    return {
      incidents: selected.map(r => fromSqlJson<Summary>(r.summary)),
      nextCursor:
        rows.length > q.limit && last
          ? Buffer.from(JSON.stringify([fromSqlNumber(last.openedTs), last.incidentId])).toString('base64url')
          : null,
    };
  }

  async detail(id: string, limit: number, now = Date.now()) {
    const pg = this.pg;
    const rows = await runLogQuery<Array<{ summary: unknown; scope: string }>>(
      this.dataSource,
      pg,
      `SELECT "summary", "scope" FROM "log_incidents" WHERE "incidentId" = ? AND "lastTs" >= ?`,
      [id, now - this.settings.retentionDays * 86_400_000],
    );
    const row = rows[0];
    if (!row) return null;
    const events = await runLogQuery<Array<{ evidence: unknown }>>(
      this.dataSource,
      pg,
      `SELECT e."evidence" FROM "log_incident_links" l JOIN "log_incident_evidence" e ON e."scope" = l."scope" AND e."eventId" = l."eventId" WHERE l."incidentId" = ? ORDER BY e."ts" ASC, e."bootId" ASC, e."seq" ASC, e."eventId" ASC LIMIT ?`,
      [id, limit + 1],
    );
    return {
      incident: fromSqlJson<Summary>(row.summary),
      evidence: events.slice(0, limit).map(r => {
        const { scope: _scope, ...rest } = fromSqlJson<IncidentEvidence>(r.evidence);
        return rest;
      }),
      evidenceTruncated: events.length > limit,
    };
  }
}
