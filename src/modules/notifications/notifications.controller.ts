import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  AccessGuard,
  type AuthenticatedRequest,
} from '../auth/access.guard.js';
import { AdminGuard } from '../auth/admin.guard.js';
import { NotificationsService } from './notifications.service.js';
import { NotificationSocket } from './notification.socket.js';

@Controller('notifications')
@UseGuards(AccessGuard)
export class NotificationsController {
  constructor(
    private readonly service: NotificationsService,
    private readonly socket: NotificationSocket,
  ) {}
  @Get() async list(
    @Req() req: AuthenticatedRequest,
    @Query('category') category?: string,
    @Query('cursor') cursor?: string,
  ) {
    return {
      code: 1000,
      result: await this.service.list(req.principal.userId, category, cursor),
    };
  }
  @Get('unread-count') async unread(@Req() req: AuthenticatedRequest) {
    return {
      code: 1000,
      result: await this.service.unread(req.principal.userId),
    };
  }
  @Patch('read-all') async readAll(@Req() req: AuthenticatedRequest) {
    return {
      code: 1000,
      result: await this.service.readAll(req.principal.userId),
    };
  }
  @Patch(':id/read') async open(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
  ) {
    return {
      code: 1000,
      result: await this.service.open(req.principal.userId, id),
    };
  }
  @Post('ws-ticket') @HttpCode(200) async ticket(
    @Req() req: AuthenticatedRequest,
  ) {
    return {
      code: 1000,
      result: await this.socket.ticket(req.headers.authorization!.slice(7)),
    };
  }
}

@Controller('admin/notification-campaigns')
@UseGuards(AccessGuard, AdminGuard)
export class NotificationCampaignsController {
  constructor(private readonly service: NotificationsService) {}
  @Get('recipients') async recipients(
    @Req() req: AuthenticatedRequest,
    @Query('prefix') prefix?: string,
  ) {
    return {
      code: 1000,
      result: await this.service.recipients(req.principal.userId, prefix),
    };
  }
  @Get() async list(@Req() req: AuthenticatedRequest) {
    return {
      code: 1000,
      result: await this.service.campaigns(req.principal.userId),
    };
  }
  @Post() @HttpCode(200) async create(
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      id: string;
      content: string;
      recipientId?: string;
      audience: string;
      confirmed?: boolean;
    },
  ) {
    return {
      code: 1000,
      result: await this.service.campaign(
        req.principal.userId,
        body ?? ({} as typeof body),
      ),
    };
  }
}
