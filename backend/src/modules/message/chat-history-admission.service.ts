import { ConflictException, HttpException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { In, IsNull, LessThan, MoreThan, Repository } from 'typeorm';
import { HistoryAttempt } from './entities/chat-history-attempt.entity';
import { Action, DAY, limits } from './chat-history.policy';

@Injectable()
export class HistoryAdmission {
  constructor(@InjectRepository(HistoryAttempt, 'data') private readonly rows: Repository<HistoryAttempt>) {}

  async status(sessionId: string, aliases: string[], actor: string) {
    const now = Date.now();
    const recent = await this.rows.find({
      where: { sessionId, started: MoreThan(String(now - DAY)) },
      order: { started: 'DESC' },
    });
    const charged = recent.filter(r => r.outcome !== 'checking');
    const chat = charged.filter(r => aliases.includes(r.chat));
    const resume = await this.rows.findOne({
      where: {
        sessionId,
        actor,
        chat: In(aliases),
        action: 'older',
        outcome: 'ok',
        started: MoreThan(String(now - 7 * DAY)),
      },
      order: { started: 'DESC' },
    });
    return {
      ...limits(
        now,
        Number(charged.find(r => r.action === 'older')?.started || 0),
        chat.filter(r => r.action === 'older').map(r => Number(r.started)),
        Number(chat.find(r => r.action === 'refetch')?.started || 0),
      ),
      fillUntil: Number(chat.find(r => r.action === 'fill')?.started || 0) + 600000,
      busy: recent.some(r => r.active && Number(r.expires) > now),
      paused: !!(await this.rows.findOneBy({ active: sessionId, outcome: 'paused' })),
      resumeCursor: resume?.cursor ?? null,
    };
  }

  async run<T>(
    sessionId: string,
    aliases: string[],
    actor: string,
    action: Action,
    work: (row: HistoryAttempt, check: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const now = Date.now();
    await this.rows.update(
      { active: sessionId, expires: LessThan(String(now)) },
      { active: null, outcome: 'interrupted' },
    );
    const row = this.rows.create({
      id: randomUUID(),
      sessionId,
      actor,
      action,
      chat: aliases[0],
      active: sessionId,
      started: String(now),
      expires: String(now + 120000),
      outcome: 'checking',
    });
    await this.rows.createQueryBuilder().insert().values(row).orIgnore().execute();
    const owner = { id: row.id, active: sessionId };
    const check = async () => {
      if (!(await this.rows.existsBy(owner))) throw new ConflictException('History lease lost');
    };
    if (!(await this.rows.existsBy(owner))) throw new ConflictException('History busy or paused');
    let charged = false;
    const timer = setInterval(() => {
      void this.rows
        .update({ ...owner, outcome: 'running' }, { expires: String(Date.now() + 120000) })
        .catch(() => undefined);
    }, 30000);
    timer.unref();
    try {
      const state = await this.status(sessionId, aliases, actor);
      const until = state[action === 'older' ? 'olderUntil' : action === 'fill' ? 'fillUntil' : 'refetchUntil'];
      if (until > state.serverNow)
        throw new HttpException(
          {
            code: 'HISTORY_COOLDOWN',
            message: 'History cooldown',
            retryAfterSeconds: Math.ceil((until - state.serverNow) / 1000),
          },
          429,
        );
      if (!(await this.rows.update(owner, { outcome: 'running', started: String(state.serverNow) })).affected)
        throw new ServiceUnavailableException();
      charged = true;
      row.outcome = 'failed';
      const result = await work(row, check);
      await check();
      if (row.outcome === 'failed') row.outcome = 'ok';
      return result;
    } finally {
      clearInterval(timer);
      if (!charged) await this.rows.delete(owner);
      else {
        const paused = row.outcome === 'paused';
        await this.rows.update(owner, {
          active: paused ? sessionId : null,
          outcome: row.outcome,
          depth: row.depth,
          returned: row.returned,
          cursor: row.cursor,
          expires: String(paused ? Number.MAX_SAFE_INTEGER : Date.now()),
        });
        const old = await this.rows.find({
          select: { id: true },
          where: { active: IsNull(), started: LessThan(String(now - 7 * DAY)) },
          take: 100,
        });
        if (old.length) await this.rows.delete({ id: In(old.map(r => r.id)) });
      }
    }
  }
}
