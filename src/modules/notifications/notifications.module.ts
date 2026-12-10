import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../../infrastructure/database/prisma.module.js';
import { RedisModule } from '../../infrastructure/redis/redis.module.js';
import {
  NotificationCampaignsController,
  NotificationsController,
} from './notifications.controller.js';
import { NotificationSocket } from './notification.socket.js';
import { NotificationsService } from './notifications.service.js';

@Module({
  imports: [AuthModule, PrismaModule, RedisModule],
  controllers: [NotificationsController, NotificationCampaignsController],
  providers: [NotificationsService, NotificationSocket],
})
export class NotificationsModule {}
