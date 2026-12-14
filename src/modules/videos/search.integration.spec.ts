import { randomUUID } from 'node:crypto';
import {
  type INestApplication,
  StreamableFile,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { StorageService } from '../../infrastructure/storage/storage.service.js';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { AccessGuard } from '../auth/access.guard.js';
import { OptionalAccessGuard } from '../auth/optional-access.guard.js';
import { TokenService } from '../auth/token.service.js';
import { SearchController } from './search.controller.js';
import { SearchService } from './search.service.js';
import { VideoMediaService } from './video-media.service.js';
import { VideosService } from './videos.service.js';
import { videoHashtags } from './video-hashtags.js';

describe('hashtags in video titles', () => {
  it('normalizes Unicode, deduplicates and keeps Vietnamese tags', () => {
    expect(
      videoHashtags('Bếp vui #NấuĂn #Na\u0302\u0301uĂn #đà_lạt! #'),
    ).toEqual([{ name: 'nấuăn' }, { name: 'đà_lạt' }]);
  });
});

const databaseUrl = process.env.SEARCH_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

integration('keyword search on MySQL', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let ownerId: string;
  let cancelledId: string;
  let soundId: string;
  let disabledSoundId: string;
  let firstId: string;
  let secondId: string;
  let videoService: VideosService;
  const username = 'dau_bep_' + randomUUID().slice(0, 8);
  const managedAvatar =
    'http://localhost:9000/short-videos/avatars/fixture.png';
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (
      url.hostname !== '127.0.0.1' ||
      url.pathname !== '/flashreel_search_test'
    )
      throw new Error('Use the dedicated local search test database');
    db = new PrismaClient({ datasourceUrl: url.href });
    const media = {
      signedUrl: async (value: string | null) => value,
      upload: async () => ({
        videoUrl: 'fixture.mp4',
        coverUrl: 'fixture.jpg',
      }),
    };
    const module = await Test.createTestingModule({
      controllers: [SearchController],
      providers: [
        SearchService,
        VideosService,
        AccessGuard,
        OptionalAccessGuard,
        {
          provide: TokenService,
          useValue: {
            verify: (token: string) => {
              if (token !== 'test-viewer')
                throw Error('Invalid test credentials');
              return { userId: ownerId, sub: username, scope: '' };
            },
          },
        },
        { provide: PrismaService, useValue: db },
        { provide: VideoMediaService, useValue: media },
        {
          provide: StorageService,
          useValue: {
            isManagedAvatar: (url: string) => url === managedAvatar,
            openImage: (url: string, directory: string) => {
              expect(url).toBe(managedAvatar);
              expect(directory).toBe('avatars');
              return new StreamableFile(image, { type: 'image/png' });
            },
          },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    videoService = app.get(VideosService);
    const account = {
      password: 'unused',
      nickname: 'Đầu Bếp',
      emailVerified: true,
      enabled: true,
      locked: false,
      followerCount: 0,
      followingCount: 0,
      videoCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const owner = await db.user.create({
      data: {
        ...account,
        username,
        avatarUrl: managedAvatar,
        email: username + '@example.test',
        accountStatus: 'ACTIVE',
      },
    });
    ownerId = owner.id;
    const cancelled = await db.user.create({
      data: {
        ...account,
        username: username + '_closed',
        email: username + '_closed@example.test',
        accountStatus: 'CANCELLED',
      },
    });
    cancelledId = cancelled.id;
    const sound = await db.sound.create({
      data: {
        title: 'Đà Lạt',
        objectKey: 'fixture-active',
        durationSeconds: 15,
      },
    });
    soundId = sound.id;
    const disabledSound = await db.sound.create({
      data: {
        title: 'Đà Lạt cũ',
        objectKey: 'fixture-disabled',
        durationSeconds: 15,
        enabled: false,
      },
    });
    disabledSoundId = disabledSound.id;

    const file = {} as Express.Multer.File;
    const first = await videoService.publish(username, 'Đà Lạt', file, {
      soundId,
      originalVolume: 60,
      musicVolume: 40,
    });
    firstId = first.id;
    const second = await videoService.publish(
      username,
      'Đà Lạt buổi tối #ĐàLạt #đàlạt',
      file,
    );
    secondId = second.id;
    const hidden = await videoService.publish(
      username,
      'Đà Lạt #hiddenDaLat',
      file,
    );
    await db.video.updateMany({
      where: { id: { in: [firstId, secondId] } },
      data: { status: 'APPROVED' },
    });
    await db.videoLike.create({
      data: { userId: ownerId, videoId: firstId, createdAt: new Date() },
    });
    await db.video.update({ where: { id: firstId }, data: { likeCount: 1 } });
    await db.video.update({
      where: { id: hidden.id },
      data: { status: 'TAKEN_DOWN' },
    });
  });

  afterAll(async () => {
    if (db) {
      if (ownerId)
        await db.videoLike.deleteMany({ where: { userId: ownerId } });
      await db.video.deleteMany({
        where: { authorId: { in: [ownerId, cancelledId].filter(Boolean) } },
      });
      await db.sound.deleteMany({
        where: { id: { in: [soundId, disabledSoundId].filter(Boolean) } },
      });
      await db.user.deleteMany({
        where: { id: { in: [ownerId, cancelledId].filter(Boolean) } },
      });
    }
    await app?.close();
    await db?.$disconnect();
  });

  it('ranks an exact title before a prefix and pages without repeating a reel', async () => {
    const first = await request(app.getHttpServer())
      .get('/search')
      .query({ q: 'da lat', type: 'reels', size: 1 })
      .expect(200);
    expect(first.body.result.data).toEqual([
      expect.objectContaining({
        id: firstId,
        authorUsername: username,
        authorAvatar: `/search/avatars/${ownerId}`,
        likeCount: 1,
        liked: false,
      }),
    ]);
    const cursor: string = first.body.result.nextCursor;
    expect(cursor).toBeTruthy();
    const second = await request(app.getHttpServer())
      .get('/search')
      .query({ q: 'da lat', type: 'reels', cursor })
      .expect(200);
    expect(second.body.result.data).toEqual([
      expect.objectContaining({ id: secondId }),
    ]);
    expect(second.body.result.nextCursor).toBeNull();
    await request(app.getHttpServer())
      .get('/search')
      .query({ q: 'da lat', type: 'sounds', cursor })
      .expect(400);
  });

  it('returns the signed-in viewer like state in the overview without sharing cache', async () => {
    const response = await request(app.getHttpServer())
      .get('/search')
      .query({ q: 'da lat', type: 'all' })
      .set('Authorization', 'Bearer test-viewer')
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    expect(response.body.result.groups.reels.data).toEqual([
      expect.objectContaining({ id: firstId, liked: true, likeCount: 1 }),
      expect.objectContaining({ id: secondId, liked: false, likeCount: 0 }),
    ]);
    await request(app.getHttpServer())
      .get('/search')
      .query({ q: 'da lat' })
      .set('Authorization', 'Bearer invalid')
      .expect(401);
  });

  it('serves managed search avatars through the API and preserves external avatars', async () => {
    const photo = await request(app.getHttpServer())
      .get(`/search/avatars/${ownerId}`)
      .expect('Content-Type', 'image/png')
      .expect(200);
    expect(photo.body).toEqual(image);
    await request(app.getHttpServer())
      .get(`/search/avatars/${cancelledId}`)
      .expect(404);

    const external = 'https://media.test/avatar.png';
    await db.user.update({
      where: { id: ownerId },
      data: { avatarUrl: external },
    });
    try {
      const result = await request(app.getHttpServer())
        .get('/search')
        .query({ type: 'users', q: username })
        .expect(200);
      expect(result.body.result.data[0].avatarUrl).toBe(external);
      await request(app.getHttpServer())
        .get(`/search/avatars/${ownerId}`)
        .expect(404);
    } finally {
      await db.user.update({
        where: { id: ownerId },
        data: { avatarUrl: managedAvatar },
      });
    }
  });

  it('searches the four categories and treats underscores and percent signs literally', async () => {
    const overview = await request(app.getHttpServer())
      .get('/search')
      .query({ q: 'da lat' })
      .expect(200);
    expect(overview.body.result.groups.sounds.data).toEqual([
      expect.objectContaining({ id: soundId }),
    ]);
    const users = await request(app.getHttpServer())
      .get('/search')
      .query({ q: '@' + username, type: 'users' })
      .expect(200);
    expect(users.body.result.data).toEqual([
      expect.objectContaining({
        id: ownerId,
        avatarUrl: `/search/avatars/${ownerId}`,
      }),
    ]);
    const literal = await request(app.getHttpServer())
      .get('/search')
      .query({ q: '%_', type: 'users' })
      .expect(200);
    expect(literal.body.result.data).toEqual([]);
    const tags = await request(app.getHttpServer())
      .get('/search')
      .query({ q: '#dalat', type: 'hashtags' })
      .expect(200);
    expect(tags.body.result.data).toEqual([
      { type: 'hashtags', id: 'đàlạt', name: 'đàlạt', reelCount: 1 },
    ]);
    const hiddenTags = await request(app.getHttpServer())
      .get('/search')
      .query({ q: 'hiddenDaLat', type: 'hashtags' })
      .expect(200);
    expect(hiddenTags.body.result.data).toEqual([]);
  });

  it('opens hashtag and sound results and updates indexed tags on resubmission', async () => {
    const tagged = await request(app.getHttpServer())
      .get('/search')
      .query({ hashtag: 'dalat', type: 'reels' })
      .expect(200);
    expect(tagged.body.result.data).toEqual([
      expect.objectContaining({ id: secondId }),
    ]);
    const bySound = await request(app.getHttpServer())
      .get('/search')
      .query({ soundId, type: 'reels' })
      .expect(200);
    expect(bySound.body.result.data).toEqual([
      expect.objectContaining({ id: firstId }),
    ]);

    await db.video.update({
      where: { id: secondId },
      data: { status: 'REJECTED' },
    });
    await videoService.resubmit(username, secondId, 'Buổi tối #nấuăn');
    await db.video.update({
      where: { id: secondId },
      data: { status: 'APPROVED' },
    });
    const old = await request(app.getHttpServer())
      .get('/search')
      .query({ hashtag: 'dalat', type: 'reels' })
      .expect(200);
    expect(old.body.result.data).toEqual([]);
    const updated = await request(app.getHttpServer())
      .get('/search')
      .query({ hashtag: 'nauan', type: 'reels' })
      .expect(200);
    expect(updated.body.result.data).toEqual([
      expect.objectContaining({ id: secondId }),
    ]);
  });
});
