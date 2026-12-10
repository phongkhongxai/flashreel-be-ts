import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import {
  AccessGuard,
  type AuthenticatedRequest,
} from '../auth/access.guard.js';
import { CommentDto } from './comments.dto.js';
import { CommentsService } from './comments.service.js';
@Controller('videos/:videoId/comments')
@UseGuards(AccessGuard)
@ApiBearerAuth('access-token')
export class CommentsController {
  constructor(private readonly service: CommentsService) {}
  @Get() list(
    @Param('videoId') id: string,
    @Query('page') page?: string,
    @Query('size') size?: string,
  ) {
    return this.service.list(id, page, size);
  }
  @Get('cursor') cursor(
    @Param('videoId') id: string,
    @Query('cursor') cursor?: string,
    @Query('size') size?: string,
    @Query('threaded') threaded?: string,
    @Req() req?: AuthenticatedRequest,
  ) {
    return this.service.cursor(
      id,
      cursor,
      size,
      threaded === 'true' ? req?.principal.userId : undefined,
    );
  }
  @Get('mention-users') async search(
    @Req() req: AuthenticatedRequest,
    @Query('prefix') prefix: string,
  ) {
    return {
      code: 1000,
      result: await this.service.search(req.principal.userId, prefix),
    };
  }
  @Get(':commentId/thread') async thread(
    @Req() req: AuthenticatedRequest,
    @Param('videoId') id: string,
    @Param('commentId') commentId: string,
  ) {
    return {
      code: 1000,
      result: await this.service.thread(id, commentId, req.principal.userId),
    };
  }
  @Get(':commentId/replies') async replies(
    @Req() req: AuthenticatedRequest,
    @Param('videoId') id: string,
    @Param('commentId') root: string,
    @Query('cursor') cursor?: string,
    @Query('size') size?: string,
  ) {
    const thread = await this.service.thread(id, root, req.principal.userId);
    return this.service.cursor(
      id,
      cursor,
      size,
      req.principal.userId,
      thread.root.id,
    );
  }
  @Patch(':commentId') async edit(
    @Req() req: AuthenticatedRequest,
    @Param('videoId') id: string,
    @Param('commentId') commentId: string,
    @Body() body: CommentDto,
  ) {
    return {
      code: 1000,
      result: await this.service.edit(req.principal, id, commentId, body),
    };
  }
  @Put(':commentId/like') async like(
    @Req() req: AuthenticatedRequest,
    @Param('videoId') id: string,
    @Param('commentId') commentId: string,
  ) {
    return {
      code: 1000,
      result: await this.service.like(req.principal, id, commentId, true),
    };
  }
  @Delete(':commentId/like') async unlike(
    @Req() req: AuthenticatedRequest,
    @Param('videoId') id: string,
    @Param('commentId') commentId: string,
  ) {
    return {
      code: 1000,
      result: await this.service.like(req.principal, id, commentId, false),
    };
  }
  @Post() @HttpCode(200) create(
    @Req() req: AuthenticatedRequest,
    @Param('videoId') id: string,
    @Body() body: CommentDto,
  ) {
    return this.service.create(req.principal, id, body);
  }
  @Delete(':commentId') @HttpCode(200) remove(
    @Req() req: AuthenticatedRequest,
    @Param('videoId') id: string,
    @Param('commentId') commentId: string,
  ) {
    return this.service.remove(req.principal, id, commentId);
  }
}
