import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Res,
  GatewayTimeoutException,
  HttpException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';
import type { Response } from 'express';
import { ApiCapability } from '../auth/capabilities/api-capability';
import { CurrentApiKey, HistoricalSessionRead } from '../auth/decorators/auth.decorators';
import { RequireCapability } from '../auth/decorators/capability.decorator';
import { ApiKey } from '../auth/entities/api-key.entity';
import { ChatHistoryService } from './chat-history.service';
import type { Action } from './chat-history.policy';

class OlderRequest {
  @IsUUID() cursor!: string;
}
@ApiTags('messages')
@Controller('sessions/:sessionId/messages/:chatId')
export class ChatHistoryController {
  constructor(private readonly history: ChatHistoryService) {}
  @Get('window')
  @Header('Cache-Control', 'private, no-store')
  @HistoricalSessionRead()
  @RequireCapability(ApiCapability.CHAT_READ)
  window(@Param('sessionId') s: string, @Param('chatId') c: string) {
    return this.history.window(s, c);
  }

  @Get('history-actions')
  @Header('Cache-Control', 'private, no-store')
  @RequireCapability(ApiCapability.CHAT_HISTORY_MANAGE)
  status(@Param('sessionId') s: string, @Param('chatId') c: string, @CurrentApiKey() key: ApiKey) {
    return this.history.status(s, c, key.id);
  }

  @Post('window/fill')
  @HttpCode(200)
  @RequireCapability(ApiCapability.CHAT_READ)
  fill(
    @Param('sessionId') s: string,
    @Param('chatId') c: string,
    @CurrentApiKey() key: ApiKey,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(s, c, key.id, 'fill', res);
  }

  @Post('history-actions/older')
  @HttpCode(200)
  @RequireCapability(ApiCapability.CHAT_HISTORY_MANAGE)
  older(
    @Param('sessionId') s: string,
    @Param('chatId') c: string,
    @CurrentApiKey() key: ApiKey,
    @Res({ passthrough: true }) res: Response,
    @Body() body: OlderRequest,
  ) {
    return this.run(s, c, key.id, 'older', res, body.cursor);
  }

  @Post('history-actions/refetch')
  @HttpCode(200)
  @RequireCapability(ApiCapability.CHAT_HISTORY_MANAGE)
  refetch(
    @Param('sessionId') s: string,
    @Param('chatId') c: string,
    @CurrentApiKey() key: ApiKey,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(s, c, key.id, 'refetch', res);
  }

  private async run(s: string, c: string, actor: string, action: Action, res: Response, cursor?: string) {
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    res.setHeader('Cache-Control', 'private, no-store');
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.history.execute(s, c, actor, action, cursor, abort.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abort.abort();
            reject(new GatewayTimeoutException());
          }, 60000);
        }),
      ]);
    } catch (e) {
      if (e instanceof HttpException && e.getStatus() === 429) {
        const body = e.getResponse() as { retryAfterSeconds?: number };
        if (body.retryAfterSeconds) res.setHeader('Retry-After', body.retryAfterSeconds);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
}
