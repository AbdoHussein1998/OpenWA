import { DataSource } from 'typeorm';
import { HistoryAttempt } from './entities/chat-history-attempt.entity';
import { HistoryAdmission } from './chat-history-admission.service';
import { AddChatHistoryControls1798043600000 as Migration } from '../../database/migrations/1798043600000-AddChatHistoryControls';

it('serializes both actions and persists independent deadlines', async () => {
  const ds = await new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: [HistoryAttempt],
  }).initialize();
  try {
    const runner = ds.createQueryRunner();
    const migration = new Migration();
    await migration.up(runner);
    const a = new HistoryAdmission(ds.getRepository(HistoryAttempt));
    const run = () => a.run('s', ['a'], 'user', 'older', async () => 1);
    const results = await Promise.allSettled([run(), run()]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    await expect(a.run('s', ['b'], 'other', 'older', async () => 2)).rejects.toMatchObject({ status: 429 });
    expect((await a.status('s', ['a'], 'user')).remaining).toBe(2);
    await a.run('s', ['a'], 'other', 'refetch', async () => 3);
    await expect(a.run('s', ['a'], 'user', 'refetch', async () => 4)).rejects.toMatchObject({ status: 429 });
    await a.run('t', ['b'], 'other', 'older', async () => 5);
    await migration.down(runner);
    await migration.up(runner);
  } finally {
    await ds.destroy();
  }
});
