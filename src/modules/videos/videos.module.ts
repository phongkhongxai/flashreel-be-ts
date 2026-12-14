import { Module } from '@nestjs/common';
import { PrismaModule } from '../../infrastructure/database/prisma.module.js';
import { RedisModule } from '../../infrastructure/redis/redis.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { VideosController } from './videos.controller.js';
import { VideoAdminController } from './video-admin.controller.js';
import { VideosService } from './videos.service.js';
import { StorageModule } from '../../infrastructure/storage/storage.module.js';
import { VideoMediaService } from './video-media.service.js';
import { VideoLikeController } from './video-like.controller.js';
import { CommentsService } from './comments.service.js';
import { VideoLikeService } from './video-like.service.js';
import { CommentsController } from './comments.controller.js';
import { CommentUpdatesSocket } from './comment-updates.socket.js';
import { AdminSoundsController, SoundsController } from './sounds.controller.js';
import { SearchController } from './search.controller.js';
import { SearchService } from './search.service.js';
import { SoundsService } from './sounds.service.js';
@Module({
  imports: [PrismaModule, RedisModule, AuthModule, StorageModule],
  controllers: [
    VideosController,
    VideoAdminController,
    VideoLikeController,
    CommentsController,
    AdminSoundsController,
    SoundsController,
    SearchController,
  ],
  providers: [
    VideosService,
    VideoMediaService,
    VideoLikeService,
    CommentsService,
    CommentUpdatesSocket,
    SoundsService,
    SearchService,
  ],
})
export class VideosModule {}
