import { Module } from '@nestjs/common';
import { PrismaModule } from '../../infrastructure/database/prisma.module.js';
import { RedisModule } from '../../infrastructure/redis/redis.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { ChatController } from './chat.controller.js';
import { ChatService } from './chat.service.js';
import { ChatSocket } from './chat.socket.js';
import { StorageModule } from '../../infrastructure/storage/storage.module.js';
import { ChatMedia } from './chat-media.service.js';
import {
  ChatMediaController,
  ChatUploadController,
} from './chat-media.controller.js';
import { ChatPush } from './chat-push.service.js';
import { ChatPresence } from './chat-presence.service.js';

@Module({
  imports: [PrismaModule, RedisModule, AuthModule, StorageModule],
  controllers: [ChatController, ChatMediaController, ChatUploadController],
  providers: [ChatService, ChatSocket, ChatMedia, ChatPush, ChatPresence],
})
export class ChatModule {}
