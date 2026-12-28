import { NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Message } from './entities/message.entity';
import { HistoryAttempt } from './entities/chat-history-attempt.entity';
import { ChatHistoryService } from './chat-history.service';
import { HistoryAdmission } from './chat-history-admission.service';
it('scopes on-demand media to an existing row and respects session, storage and archive policy', async () => {
  const db = await new DataSource({
    type: 'better-sqlite3', database: ':memory:', entities: [Message, HistoryAttempt], synchronize: true,
  }).initialize();
  try {
    const repo = db.getRepository(Message);
    const chat = '123@c.us';
    await repo.insert({ sessionId: 's', chatId: chat, from: chat, to: 'me', waMessageId: 'wamid',
      type: 'image', metadata: { media: { omitted: true, mimetype: '' } } });
    const settings: Record<string, boolean> = { 'chatMedia.onDemand': false };
    const engine = { getStatus: () => 'ready', fetchChatAttachment: jest.fn().mockResolvedValue({
      data: 'YWJj', mimetype: 'image/jpeg',
    }) };
    const registry = { get: () => engine, isLive: jest.fn().mockReturnValue(true) };
    const archive = { enabled: true, archive: jest.fn() };
    const storage = { resolveJidCandidates: (c: string) => [c], getChatMedia: jest.fn().mockRejectedValue(new NotFoundException()) };
    const service = new ChatHistoryService(repo, storage as never, new HistoryAdmission(db.getRepository(HistoryAttempt)),
      registry as never, { get: () => undefined } as never,
      { get: (key: string, fallback: unknown) => settings[key] ?? fallback } as never, {} as never, archive as never);
    const load = () => service.attachment('s', chat, 'wamid');
    await expect(load()).rejects.toMatchObject({ status: 404 });
    settings['chatMedia.onDemand'] = true;
    await expect(service.attachment('other', chat, 'wamid')).rejects.toMatchObject({ status: 404 });
    await expect(service.attachment('s', '999@c.us', 'wamid')).rejects.toMatchObject({ status: 404 });
    expect((await service.window('s', chat)).messages[0].metadata.media).toMatchObject({ onDemand: true });
    expect(engine.fetchChatAttachment).not.toHaveBeenCalled();
    await expect(load()).resolves.toEqual({ mimetype: 'image/jpeg', buffer: Buffer.from('abc') });
    expect(engine.fetchChatAttachment).toHaveBeenCalledWith([chat], 'wamid');
    expect(archive.archive).not.toHaveBeenCalled();
    settings['chatMedia.archiveOutbound'] = true;
    await load();
    expect(archive.archive).toHaveBeenCalledTimes(1);
    registry.isLive.mockReturnValue(false);
    await expect(load()).rejects.toMatchObject({ status: 409 });
    expect(archive.archive).toHaveBeenCalledTimes(1);
    storage.getChatMedia.mockResolvedValueOnce({ mimetype: 'image/png', buffer: Buffer.from('stored') });
    await expect(load()).resolves.toMatchObject({ mimetype: 'image/png' });
    expect(engine.fetchChatAttachment).toHaveBeenCalledTimes(3);
  } finally {
    await db.destroy();
  }
});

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
