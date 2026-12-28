import { DataSource } from 'typeorm';
import { Message } from './entities/message.entity';
import { HistoryAttempt } from './entities/chat-history-attempt.entity';
import { ChatHistoryService } from './chat-history.service';
import { HistoryAdmission } from './chat-history-admission.service';
it('pages timestamp ties and requests a fixed fresh window', async () => {
  const db = await new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: [Message, HistoryAttempt],
    synchronize: true,
  }).initialize();
  try {
    const messages = db.getRepository(Message);
    const engine = { getStatus: () => 'ready', getChatHistory: jest.fn().mockResolvedValue([]) };
    const service = new ChatHistoryService(
      messages,
      { resolveJidCandidates: (c: string) => [c] } as any,
      new HistoryAdmission(db.getRepository(HistoryAttempt)),
      { get: () => engine, isLive: () => true } as any,
      { get: () => null } as any,
      { get: () => 'whatsapp-web.js' } as any,
      { persistHistoryMessages: jest.fn() } as any,
    );
    const chat = '12@c.us';
    for (let n = 0; n < 8; n++)
      await messages.insert(
        Array.from({ length: 100 }, (_, i) => ({
          sessionId: 's',
          chatId: chat,
          from: chat,
          to: 'me',
          waMessageId: String(n * 100 + i),
          createdAt: new Date(123456789),
        })),
      );
    const first = await service.window('s', chat);
    expect(first.messages.length).toBe(300);
    const older = await service.execute('s', chat, 'key', 'older', first.oldestCursor);
    expect(new Set([...first.messages, ...older.messages].map(x => x.id)).size).toBe(800);
    expect(engine.getChatHistory).not.toHaveBeenCalled();
    await service.execute('s', chat, 'key', 'refetch');
    expect(engine.getChatHistory).toHaveBeenCalledWith(chat, 300, false, undefined, undefined);
    // Advance the stored attempt instead of modifying the process clock.
    const ledger = db.getRepository(HistoryAttempt);
    await ledger.update({action:'older'}, {started:String(Date.now()-181000)});
    await service.execute('s',chat,'key','older',older.oldestCursor);
    expect(engine.getChatHistory).toHaveBeenLastCalledWith(chat,1300,false,undefined,undefined);
    await expect(service.execute('s',chat,'second','older',older.oldestCursor)).rejects.toMatchObject({status:429});
    await expect(service.execute('s','13@c.us','key','older',older.oldestCursor)).rejects.toMatchObject({status:409});
    await service.execute('s',chat,'key','fill');
    expect(engine.getChatHistory).toHaveBeenCalledTimes(2);
    await service.execute('s','14@c.us','key','fill');
    await service.execute('s','14@c.us','key','fill');
    expect(engine.getChatHistory).toHaveBeenCalledTimes(3);
    expect(engine.getChatHistory).toHaveBeenLastCalledWith('14@c.us',300,false,undefined,undefined);
  } finally {
    await db.destroy();
  }
});
