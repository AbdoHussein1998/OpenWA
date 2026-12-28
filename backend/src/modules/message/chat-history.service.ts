import { BadRequestException, ConflictException, Injectable, NotFoundException, NotImplementedException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EngineStatus } from '../../engine/interfaces/whatsapp-engine.interface';
import { toNeutralJid } from '../../engine/identity/wa-id';
import { SessionRestrictionStore } from '../session/session-restriction-store.service';
import { MessageProjector } from '../session/message-projector.service';
import { Message, MessageDirection } from './entities/message.entity';
import { inertMimetype, MessageService, spendInlineMediaBudget, resolveMessageListInlineMediaBudgetBytes } from './message.service';
import { ChatMediaArchiveService } from '../chat-media/chat-media-archive.service';
import { MEDIA_MESSAGE_TYPES } from '../session/message-row.mapper';
import { isMediaDownloadEnabled } from '../../engine/adapters/inbound-media-cap';
import { HistoryAdmission } from './chat-history-admission.service';
import { Action, WINDOW, PAGE, MAX_DEPTH } from './chat-history.policy';

@Injectable()
export class ChatHistoryService {
  constructor(
    @InjectRepository(Message, 'data') private readonly db: Repository<Message>,
    private readonly messages: MessageService,
    private readonly admission: HistoryAdmission,
    private readonly engines: EngineRegistry,
    private readonly restrictions: SessionRestrictionStore,
    private readonly config: ConfigService,
    private readonly projector: MessageProjector,
    @Optional() private readonly archive?: ChatMediaArchiveService,
  ) {}

  private aliases(chat: string) {
    if (!/^[a-zA-Z0-9_-]{1,100}@(c[.]us|s[.]whatsapp[.]net|lid|g[.]us)$/.test(chat))
      throw new BadRequestException('Invalid chat');
    const ids = this.messages.resolveJidCandidates(toNeutralJid(chat));
    const phone = ids.find(id => id.endsWith('@c.us'));
    return phone ? [...new Set([...this.messages.resolveJidCandidates(phone), ...ids])] : ids;
  }
  async status(s: string, c: string, actor: string) {
    const state = await this.admission.status(s, this.aliases(c), actor);
    const supported = this.config.get('engine.type', 'whatsapp-web.js') === 'whatsapp-web.js';
    return {
      ...state,
      supported,
      ready:
        supported &&
        !state.paused &&
        !this.restrictions.get(s) &&
        this.engines.get(s)?.getStatus() === EngineStatus.READY,
    };
  }

  private scoped(s: string, c: string) {
    return this.db
      .createQueryBuilder('m')
      .where('m.sessionId = :s AND m.chatId IN (:...ids)', { s, ids: this.aliases(c) });
  }
  private boundary() {
    return '(m.createdAt, m.id) < (SELECT a."createdAt", a.id FROM messages a WHERE a.id = :cursor)';
  }
  async window(s: string, c: string, cursor?: string) {
    const size = cursor ? PAGE : WINDOW;
    const query = this.scoped(s, c);
    if (cursor) query.andWhere(this.boundary(), { cursor });
    const keys = await query
      .select(['m.id', 'm.createdAt'])
      .orderBy('m.createdAt', 'DESC')
      .addOrderBy('m.id', 'DESC')
      .take(size + 1)
      .getMany();
    const messages: Message[] = [];
    for (let i = 0; i < Math.min(size, keys.length); i += 50) {
      const batch = await this.db.find({
        where: { sessionId: s, id: In(keys.slice(i, i + 50).map(k => k.id)) },
        order: { createdAt: 'DESC', id: 'DESC' },
      });
      messages.push(
        ...spendInlineMediaBudget(batch, cursor || i >= 100 ? 0 : resolveMessageListInlineMediaBudgetBytes()),
      );
    }
    spendInlineMediaBudget(messages, cursor ? 0 : resolveMessageListInlineMediaBudgetBytes());
    if (this.onDemandEnabled()) {
      for (const message of messages) {
        const media = message.metadata?.media as { omitted?: boolean; onDemand?: boolean } | undefined;
        if (media?.omitted && MEDIA_MESSAGE_TYPES.has(message.type)) media.onDemand = true;
      }
    }
    return { messages, oldestCursor: messages.at(-1)?.id, hasOlderStored: keys.length > size };
  }

  private onDemandEnabled() {
    return this.config.get('chatMedia.onDemand', false) === true && isMediaDownloadEnabled();
  }

  // The ordinary GET remains a storage-only read, including for deleted sessions.
  async attachment(s: string, c: string, messageId: string) {
    if (!this.onDemandEnabled()) throw new NotFoundException();
    const aliases = this.aliases(c);
    const row = await this.db.findOne({ where: { sessionId: s, chatId: In(aliases), waMessageId: messageId } });
    if (!row || !MEDIA_MESSAGE_TYPES.has(row.type)) throw new NotFoundException();
    try {
      return await this.messages.getChatMedia(s, row.chatId, messageId);
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
    }
    if (!(row.metadata?.media as { omitted?: boolean })?.omitted) throw new NotFoundException();
    const engine = this.engines.get(s);
    if (!engine?.fetchChatAttachment || engine.getStatus() !== EngineStatus.READY || this.restrictions.get(s)) {
      throw new ConflictException('Session unavailable');
    }
    const media = await engine.fetchChatAttachment(aliases, row.waMessageId);
    if (!this.engines.isLive(s, engine) || engine.getStatus() !== EngineStatus.READY || this.restrictions.get(s)) {
      throw new ConflictException('Session unavailable');
    }
    if (!media?.data || !media.mimetype || media.omitted) throw new NotFoundException('Media unavailable');
    const ttl = this.config.get<number>('chatMedia.ttlDays', 0);
    const withinRetention = !ttl || row.createdAt.getTime() >= Date.now() - ttl * 86400000;
    const mayArchive = row.direction === MessageDirection.INCOMING || this.config.get('chatMedia.archiveOutbound', false);
    if (withinRetention && mayArchive && this.archive?.enabled) {
      await this.archive.archive({ ...row, metadata: { media } });
    }
    return { buffer: Buffer.from(media.data, 'base64'), mimetype: inertMimetype(media.mimetype) };
  }

  async execute(s: string, c: string, actor: string, action: Action, cursor?: string, signal?: AbortSignal) {
    const state = await this.status(s, c, actor);
    const older = action === 'older';
    let depth = WINDOW;
    if (older) {
      if (!cursor || !(await this.scoped(s, c).andWhere('m.id = :cursor', { cursor }).getExists()))
        throw new ConflictException('Invalid boundary');
      const rank = await this.scoped(s, c)
        .andWhere('NOT ' + this.boundary(), { cursor })
        .getCount();
      const stored = await this.scoped(s, c).andWhere(this.boundary(), { cursor }).getCount();
      if (stored >= PAGE || rank >= MAX_DEPTH || !state.ready) depth = 0;
      else {
        // New live arrivals can push a valid first-page anchor past 300.
        // Only a previously issued continuation may request a deeper window.
        depth = Math.min(MAX_DEPTH, (state.resumeCursor === cursor ? rank : Math.min(rank, WINDOW)) + PAGE);
      }
      if (!depth && !stored) return { ...(await this.window(s, c, cursor)), outcome: 'end' };
    }
    if (
      action === 'fill' &&
      (state.fillUntil > Date.now() || !state.ready || state.busy || (await this.scoped(s, c).getCount()) >= WINDOW)
    )
      return this.window(s, c);
    if (depth && !state.supported) throw new NotImplementedException();
    if (depth && !state.ready) throw new ConflictException('Session unavailable');
    return this.admission.run(s, this.aliases(c), actor, action, async (row, check) => {
      row.depth = depth;
      if (depth) {
        const engine = this.engines.get(s);
        if (signal?.aborted || !engine || engine.getStatus() !== EngineStatus.READY || this.restrictions.get(s))
          throw new ConflictException();
        try {
          const batch = await engine.getChatHistory(c, depth, false, undefined, signal);
          await check();
          if (signal?.aborted || !this.engines.isLive(s, engine)) throw new ConflictException();
          row.returned = batch.length;
          if (this.restrictions.get(s)) throw new ConflictException('Account restricted');
          await this.projector.persistHistoryMessages(s, batch);
        } catch (e) {
          if ((e as { status?: number })?.status === 429) row.outcome = 'paused';
          throw e;
        }
      }
      const page = await this.window(s, c, older ? cursor : undefined);
      row.cursor = page.oldestCursor ?? cursor ?? null;
      return { ...page, outcome: page.messages.length ? 'ok' : 'end' };
    });
  }
}
