import {
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import {
  AccessGuard,
  type AuthenticatedRequest,
} from '../auth/access.guard.js';
import { ChatMedia } from './chat-media.service.js';
import { ChatService, chatId } from './chat.service.js';
import { ChatMetrics } from './chat-metrics.js';

@Controller('chat')
@UseGuards(AccessGuard)
@UseInterceptors(ChatMetrics)
export class ChatUploadController {
  constructor(
    private readonly chat: ChatService,
    private readonly media: ChatMedia,
  ) {}

  @Put('conversations/:id/attachments/:attachmentId')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 50 * 1024 * 1024, files: 1, fields: 0 },
    }),
  )
  async upload(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (!this.chat.enabled(req.principal.userId)) throw new NotFoundException();
    return {
      code: 1000,
      result: await this.media.upload(
        req.principal.userId,
        chatId(id),
        chatId(attachmentId),
        file,
      ),
    };
  }

  @Post('attachments/:id/ticket')
  @HttpCode(200)
  async ticket(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    if (!this.chat.enabled(req.principal.userId)) throw new NotFoundException();
    return {
      code: 1000,
      result: await this.media.ticket(
        req.principal.userId,
        chatId(id),
        req.headers.authorization!.slice(7),
      ),
    };
  }
}

@Controller('chat/media')
export class ChatMediaController {
  constructor(
    private readonly chat: ChatService,
    private readonly media: ChatMedia,
  ) {}

  @Get(':ticket')
  async stream(
    @Param('ticket') ticket: string,
    @Headers('range') range: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (!this.chat.enabled()) throw new NotFoundException();
    const file = await this.media.stream(chatId(ticket), range);
    response.status(file.status);
    response.setHeader('Accept-Ranges', 'bytes');
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (file.contentRange)
      response.setHeader('Content-Range', file.contentRange);
    return (
      file.stream &&
      new StreamableFile(file.stream, {
        type: file.contentType,
        length: file.length,
      })
    );
  }
}
