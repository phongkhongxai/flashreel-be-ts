import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import {
  AccessGuard,
  type AuthenticatedRequest,
} from '../auth/access.guard.js';
import { ChatError, ChatService, chatId } from './chat.service.js';
import { ChatSocket } from './chat.socket.js';
import { ChatPush } from './chat-push.service.js';
import { ChatMetrics } from './chat-metrics.js';
import { ChatPresence } from './chat-presence.service.js';

@Controller('chat')
@ApiBearerAuth('access-token')
@UseGuards(AccessGuard)
@UseInterceptors(ChatMetrics)
export class ChatController {
  constructor(
    private readonly chat: ChatService,
    private readonly socket: ChatSocket,
    private readonly push: ChatPush,
    private readonly presence: ChatPresence,
  ) {}

  @Get('push')
  pushSettings(@Req() req: AuthenticatedRequest) {
    this.actor(req);
    return { code: 1000, result: { publicKey: this.push.vapidPublicKey() } };
  }

  @Put('push/devices')
  async registerDevice(
    @Req() req: AuthenticatedRequest,
    @Body() body: Record<string, unknown>,
  ) {
    return {
      code: 1000,
      result: await this.push.register(this.actor(req), body ?? {}),
    };
  }

  @Delete('push/devices/:id')
  async unregisterDevice(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
  ) {
    return {
      code: 1000,
      result: await this.push.remove(this.actor(req), chatId(id)),
    };
  }

  @Post('ws-ticket')
  @HttpCode(200)
  async ticket(@Req() req: AuthenticatedRequest) {
    this.actor(req);
    return {
      code: 1000,
      result: await this.socket.ticket(req.headers.authorization!.slice(7)),
    };
  }

  private actor(request: AuthenticatedRequest) {
    if (!this.chat.enabled(request.principal.userId))
      throw new NotFoundException();
    return request.principal.userId;
  }

  @Get('settings')
  async settings(@Req() req: AuthenticatedRequest) {
    return { code: 1000, result: await this.chat.settings(this.actor(req)) };
  }

  @Get('badge')
  async badge(@Req() req: AuthenticatedRequest) {
    return { code: 1000, result: await this.chat.badge(this.actor(req)) };
  }

  @Put('settings')
  async updateSettings(
    @Req() req: AuthenticatedRequest,
    @Body('privacy') privacy: unknown,
  ) {
    if (privacy === undefined)
      throw new ChatError('Messaging preference is required');
    return {
      code: 1000,
      result: await this.chat.settings(this.actor(req), privacy),
    };
  }

  @Get('conversations')
  async inbox(
    @Req() req: AuthenticatedRequest,
    @Query('box') box?: string,
    @Query('before') before?: string,
  ) {
    return {
      code: 1000,
      result: await this.chat.inbox(this.actor(req), box, before),
    };
  }

  @Put('conversations/direct')
  async open(
    @Req() req: AuthenticatedRequest,
    @Body('peerId') peerId: unknown,
  ) {
    return {
      code: 1000,
      result: await this.chat.open(this.actor(req), peerId),
    };
  }

  @Get('conversations/:id')
  async detail(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    return {
      code: 1000,
      result: await this.chat.detail(this.actor(req), chatId(id)),
    };
  }

  @Get('conversations/:id/messages')
  async history(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Query('before') before?: string,
  ) {
    return {
      code: 1000,
      result: await this.chat.history(this.actor(req), chatId(id), before),
    };
  }

  @Post('conversations/:id/messages')
  @HttpCode(200)
  async send(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return {
      code: 1000,
      result: await this.chat.send(this.actor(req), chatId(id), body ?? {}),
    };
  }

  @Patch('conversations/:id/request')
  async decide(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body('accept') accept: unknown,
  ) {
    return {
      code: 1000,
      result: await this.chat.requestDecision(
        this.actor(req),
        chatId(id),
        accept,
      ),
    };
  }

  @Put('conversations/:id/read')
  async read(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body('sequence') sequence: unknown,
  ) {
    return {
      code: 1000,
      result: await this.chat.memberUpdate(
        this.actor(req),
        chatId(id),
        'read',
        sequence,
      ),
    };
  }

  @Put('conversations/:id/mute')
  async mute(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body('muted') muted: unknown,
  ) {
    return {
      code: 1000,
      result: await this.chat.memberUpdate(
        this.actor(req),
        chatId(id),
        'mute',
        muted,
      ),
    };
  }

  @Put('blocks/:peerId')
  async block(
    @Req() req: AuthenticatedRequest,
    @Param('peerId') peerId: string,
  ) {
    return {
      code: 1000,
      result: await this.chat.setBlock(this.actor(req), chatId(peerId), true),
    };
  }

  @Delete('blocks/:peerId')
  async unblock(
    @Req() req: AuthenticatedRequest,
    @Param('peerId') peerId: string,
  ) {
    return {
      code: 1000,
      result: await this.chat.setBlock(this.actor(req), chatId(peerId), false),
    };
  }

  @Delete('conversations/:id/messages/:messageId')
  async hide(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
  ) {
    return {
      code: 1000,
      result: await this.chat.changeMessage(
        this.actor(req),
        chatId(id),
        chatId(messageId),
        'hide',
      ),
    };
  }

  @Put('conversations/:id/messages/:messageId/revoke')
  async revoke(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
  ) {
    return {
      code: 1000,
      result: await this.chat.changeMessage(
        this.actor(req),
        chatId(id),
        chatId(messageId),
        'revoke',
      ),
    };
  }

  @Put('conversations/:id/messages/:messageId/reaction')
  async react(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body('emoji') emoji: unknown,
  ) {
    return {
      code: 1000,
      result: await this.chat.changeMessage(
        this.actor(req),
        chatId(id),
        chatId(messageId),
        'react',
        emoji,
      ),
    };
  }

  @Get('sync')
  async sync(
    @Req() req: AuthenticatedRequest,
    @Query('after') after?: string,
    @Query('delta') delta?: string,
    @Query('conversationId') conversationId?: string,
  ) {
    return {
      code: 1000,
      result: await this.chat.sync(
        this.actor(req),
        after,
        delta === 'true',
        conversationId ? chatId(conversationId) : undefined,
      ),
    };
  }

  @Get('presence')
  async getPresence(
    @Req() req: AuthenticatedRequest,
    @Query('ids') rawIds?: string,
  ) {
    const userId = this.actor(req);
    if (typeof rawIds !== 'string' || !rawIds || rawIds.length > 3700)
      throw new ChatError('Invalid presence request');
    const ids = [...new Set(rawIds.split(',').map(chatId))];
    if (ids.length > 100) throw new ChatError('Too many conversations');
    return { code: 1000, result: await this.presence.snapshot(userId, ids) };
  }
}
