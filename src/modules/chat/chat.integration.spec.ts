import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { jest } from '@jest/globals';
import WebSocket from 'ws';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { StorageService } from '../../infrastructure/storage/storage.service.js';
import { RedisService } from '../../infrastructure/redis/redis.service.js';
import { TokenService } from '../auth/token.service.js';
import { ChatPush } from './chat-push.service.js';
import { ChatPresence } from './chat-presence.service.js';
import { ChatService } from './chat.service.js';
import { ChatSocket } from './chat.socket.js';
import { NotificationSocket } from '../notifications/notification.socket.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { CommentUpdatesSocket } from '../videos/comment-updates.socket.js';
import { hash } from 'bcryptjs';

const testDatabase = process.env.CHAT_TEST_DATABASE_URL;
const integration = testDatabase ? describe : describe.skip;

integration('chat on MySQL and Redis', () => {
  let app: INestApplication;
  let db: PrismaService;
  let origin: string;
  let alice: string;
  let bob: string;
  let outsider: string;
  const access = new Map<string, string>();

  beforeAll(async () => {
    const url = new URL(testDatabase!);
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/flashreel_chat_test')
      throw new Error('Use the dedicated local chat test schema');
    process.env.DATABASE_URL = url.href;
    process.env.REDIS_URL = 'redis://127.0.0.1:6379/14';
    process.env.NODE_ENV = 'test';
    process.env.CORS_ORIGINS = '*';
    process.env.CHAT_ENABLED = 'true';
    process.env.CHAT_ALLOWED_USER_IDS = '';
    process.env.CHAT_VAPID_PUBLIC_KEY = '';
    process.env.CHAT_FCM_SERVICE_ACCOUNT = '';
    if (process.env.CHAT_TEST_MEDIA === 'true') {
      process.env.MINIO_ENDPOINT = '127.0.0.1';
      process.env.MINIO_PORT = '9000';
      process.env.MINIO_USE_SSL = 'false';
      process.env.MINIO_PUBLIC_URL = 'http://127.0.0.1:9000';
      process.env.MINIO_BUCKET = 'flashreel-chat-test';
    }
    const { AppModule } = await import('../../app.module.js');
    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await app.get(ChatSocket).attach(app.getHttpServer());
    await app.get(NotificationSocket).attach(app.getHttpServer());
    await app.get(CommentUpdatesSocket).attach(app.getHttpServer());
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
    db = app.get(PrismaService);
    const tokenService = app.get(TokenService);
    const password = await hash('local-test-password', 4);
    await db.role.upsert({ where: { name: 'ADMIN' }, create: { name: 'ADMIN' }, update: {} });
    [alice, bob, outsider] = await Promise.all(
      ['alice', 'bob', 'outsider'].map(async (name) => {
        const username = name + '-' + randomUUID().slice(0, 8) + (name === 'alice' ? '.' : '');
        const record = await db.user.create({
          data: {
            username,
            email: username + '@example.test',
            password,
            nickname: name,
            emailVerified: true,
            enabled: true,
            locked: false,
            accountStatus: 'ACTIVE',
            followerCount: 0n,
            followingCount: 0n,
            videoCount: 0n,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...(name === 'outsider' && { roles: { create: { roleId: 'ADMIN' } } }),
          },
        });
        const pair = await tokenService.issue({
          id: record.id,
          username,
          scope: name === 'outsider' ? 'ROLE_ADMIN' : '',
        });
        access.set(record.id, pair.accessToken);
        return record.id;
      }),
    );
  }, 30000);

  afterAll(async () => {
    await app?.close();
  });

  async function api(
    actor: string,
    path: string,
    method = 'GET',
    body?: object,
    status = 200,
  ) {
    return request(actor, '/chat' + path, method, body, status);
  }

  it('accepts only administrators on the admin login and admin endpoints', async () => {
    const adminPath = '/auth/admin/session';
    expect((await fetch(origin + adminPath)).status).toBe(401);
    for (const path of [adminPath, '/admin/videos?page=100000', '/admin/sounds', '/admin/notification-campaigns']) {
      await request(alice, path, 'GET', undefined, 403);
      await request(outsider, path);
    }
    const customer = await db.user.findUniqueOrThrow({ where: { id: alice } });
    await request(alice, '/auth/admin/login', 'POST', {
      username: customer.username, password: 'local-test-password',
    }, 403);
    const admin = await db.user.findUniqueOrThrow({ where: { id: outsider } });
    const adminLogin = await request(alice, '/auth/admin/login', 'POST', {
      username: admin.email, password: 'local-test-password',
    });
    expect(adminLogin).toMatchObject({ authenticated: true, username: admin.username });
    const reviewer = await app.get(TokenService).issue({
      id: customer.id, username: customer.username, scope: 'ROLE_REVIEWER',
    });
    expect((await fetch(origin + '/admin/videos', {
      headers: { Authorization: 'Bearer ' + reviewer.accessToken },
    })).status).toBe(403);
    const adminRole = { userId: outsider, roleId: 'ADMIN' };
    await db.userRole.delete({ where: { userId_roleId: adminRole } });
    try {
      await request(outsider, adminPath, 'GET', undefined, 403);
      await request(outsider, '/admin/videos', 'GET', undefined, 403);
    } finally {
      await db.userRole.create({ data: adminRole });
    }
  }, 20000);

  async function request(actor: string, path: string, method = 'GET', body?: object, status = 200) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + access.get(actor),
        'Content-Type': 'application/json',
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const payload = await response.json();
    if (response.status !== status) {
      throw new Error(
        method +
          ' ' +
          path +
          ': expected ' +
          status +
          ', got ' +
          response.status +
          ' ' +
          JSON.stringify(payload),
      );
    }
    return payload.result;
  }

  it('streams committed comment changes to the current reel subscription only', async () => {
    const video = await db.video.create({
      data: {
        title: 'Comment WebSocket test', videoUrl: 'https://example.test/reel.mp4',
        status: 'APPROVED', authorId: alice, viewCount: 0, likeCount: 0,
        approvedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
      },
    });
    const path = '/videos/' + video.id + '/comments';
    const root = await request(alice, path, 'POST', { content: 'Original' });
    const updates = new WebSocket(origin.replace(/^http/, 'ws') + '/videos/comments/ws');
    const frames: { type: string; videoId: string }[] = [];
    updates.on('message', (data) => frames.push(JSON.parse(data.toString())));
    const watch = (id: string) => updates.send(JSON.stringify({ type: 'watch', videoId: id }));
    const changes = () => frames.filter((frame) => frame.type === 'change');
    try {
      await waitFor(() => updates.readyState === WebSocket.OPEN);
      watch(video.id);
      await waitFor(() => frames.some((frame) => frame.type === 'watching' && frame.videoId === video.id));
      const body = { content: 'Live reply', parentCommentId: root.id, replyToCommentId: root.id, clientMutationId: randomUUID() };
      const reply = await request(bob, path, 'POST', body);
      await waitFor(() => changes().length === 1);
      expect(changes()[0]).toEqual({ type: 'change', videoId: video.id });
      expect((await db.video.findUniqueOrThrow({ where: { id: video.id } })).commentCount).toBe(2n);
      expect((await request(alice, path + '/' + root.id + '/replies')).data).toEqual([expect.objectContaining({ id: reply.id })]);

      expect((await request(bob, path, 'POST', body)).id).toBe(reply.id);
      await request(bob, path + '/' + reply.id, 'DELETE');
      await waitFor(() => changes().length >= 2);
      const otherId = randomUUID();
      watch(otherId);
      await waitFor(() => frames.some((frame) => frame.type === 'watching' && frame.videoId === otherId));
      await request(alice, path, 'POST', { content: 'Off-screen comment' });
      app.get(CommentUpdatesSocket).publish(otherId);
      await waitFor(() => changes().some((frame) => frame.videoId === otherId));
      expect(changes().map((frame) => frame.videoId)).toEqual([video.id, video.id, otherId]);
    } finally {
      updates.terminate();
      await db.notification.deleteMany({ where: { videoId: video.id } });
    }
  }, 20000);

  it('threads replies, deduplicates notices and enforces ownership, mention and block rules', async () => {
    const video = await db.video.create({ data: {
      title: 'Notification test', videoUrl: 'https://example.test/reel.mp4', status: 'APPROVED',
      authorId: alice, likeCount: 0, viewCount: 0, approvedAt: new Date(),
      createdAt: new Date(), updatedAt: new Date(),
    } });
    const username = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id } })).username;
    const comments = '/videos/' + video.id + '/comments';
    const root = await request(alice, comments, 'POST', { content: 'Original comment' });
    expect((await request(alice, '/notifications/unread-count')).count).toBe(0);
    const body = { content: 'Hi @' + await username(alice), parentCommentId: root.id,
      replyToCommentId: root.id, mentionedUserIds: [alice], clientMutationId: randomUUID() };
    const [reply, retry] = await Promise.all([
      request(bob, comments, 'POST', body), request(bob, comments, 'POST', body),
    ]);
    expect(retry.id).toBe(reply.id);
    await request(bob, comments, 'POST', { ...body, content: 'different' }, 409);
    await request(bob, comments, 'POST', { content: 'wrong mention', mentionedUserIds: [alice] }, 400);

    const inbox = await request(alice, '/notifications?category=comments');
    expect(inbox.data).toEqual([expect.objectContaining({ kind: 'REPLY', readAt: null })]);
    expect((await request(alice, '/notifications?category=mentions')).data).toEqual([]);
    await request(bob, '/notifications/' + inbox.data[0].id + '/read', 'PATCH', undefined, 404);
    await request(alice, '/notifications/' + inbox.data[0].id + '/read', 'PATCH');
    expect((await request(alice, '/notifications/unread-count')).count).toBe(0);
    await request(bob, comments + '/' + reply.id, 'PATCH', {
      content: 'Hi @' + await username(outsider), mentionedUserIds: [outsider],
    });
    expect((await request(outsider, '/notifications?category=mentions')).data).toHaveLength(1);
    await request(bob, comments + '/' + reply.id, 'PATCH', { content: 'Removed tag' });
    await request(bob, comments + '/' + reply.id, 'PATCH', {
      content: 'Again @' + await username(outsider), mentionedUserIds: [outsider],
    });
    expect((await request(outsider, '/notifications?category=mentions')).data).toHaveLength(1);

    const like = comments + '/' + reply.id + '/like';
    await Promise.all([request(alice, like, 'PUT'), request(alice, like, 'PUT')]);
    const [notice] = (await request(bob, '/notifications?category=likes')).data;
    await request(bob, '/notifications/read-all', 'PATCH');
    await request(alice, like, 'DELETE');
    await request(alice, like, 'PUT');
    expect((await request(bob, '/notifications?category=likes')).data).toEqual([
      expect.objectContaining({ id: notice.id, createdAt: notice.createdAt, readAt: expect.any(String) }),
    ]);

    await request(alice, comments + '/' + root.id, 'DELETE');
    const target = await request(alice, comments + '/' + reply.id + '/thread');
    expect(target.root).toMatchObject({ id: root.id, deleted: true, replyCount: 1 });
    expect(target.target.id).toBe(reply.id);
    expect((await request(alice, comments + '/cursor')).data).toEqual([]);

    await db.chatBlock.create({ data: { blockerId: outsider, blockedId: alice } });
    try {
      await request(alice, comments, 'POST', { content: '@' + await username(outsider), mentionedUserIds: [outsider] });
      expect((await request(outsider, '/notifications?category=mentions')).data).toHaveLength(1);
    } finally {
      await db.chatBlock.deleteMany({ where: { blockerId: outsider, blockedId: alice } });
    }
    await request(alice, '/admin/notification-campaigns', 'GET', undefined, 403);
  }, 20000);

  it('broadcasts a durable campaign change over Redis, and retries its ID without creating another notice', async () => {
    await request(outsider, '/admin/notification-campaigns', 'POST', {
      audience: 'all', id: randomUUID(), content: 'Confirmation required',
    }, 400);
    const firstSeen = new Set((await request(bob, '/notifications?category=other')).data.map((row: { id: string }) => row.id));
    const { through } = await request(bob, '/notifications/read-all', 'PATCH');
    const { ticket } = await request(bob, '/notifications/ws-ticket', 'POST');
    const socket = new WebSocket(origin.replace(/^http/, 'ws') + '/notifications/ws');
    const frames: string[] = [];
    socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', ticket })));
    socket.on('message', (message) => frames.push(JSON.parse(message.toString()).type));
    try {
      await waitFor(() => frames.includes('ready'));
      const campaign = { audience: 'user', recipientId: bob, id: randomUUID(), content: 'System maintenance' };
      await request(outsider, '/admin/notification-campaigns', 'POST', campaign);
      await request(outsider, '/admin/notification-campaigns', 'POST', campaign);
      await request(outsider, '/admin/notification-campaigns', 'POST', { ...campaign, content: 'Changed' }, 409);
      await waitFor(() => frames.includes('change'));
      let finished = false;
      for (let attempt = 0; attempt < 35 && !finished; attempt++) {
        finished = (await request(outsider, '/admin/notification-campaigns')).some(
          (row: { id: string; completedAt?: string; delivered: number }) => row.id === campaign.id && !!row.completedAt && row.delivered === 1,
        );
        if (!finished) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(finished).toBe(true);
      const added = (await request(bob, '/notifications?category=other')).data.filter((row: { id: string }) => !firstSeen.has(row.id));
      expect(added).toEqual([expect.objectContaining({ kind: 'SYSTEM', readAt: null, content: campaign.content })]);
      expect(BigInt(added[0].id) > BigInt(through)).toBe(true);
      expect((await request(alice, '/notifications?category=other')).data).toHaveLength(0);
    } finally {
      socket.terminate();
    }
  }, 20000);

  it('resumes a queued broadcast across batches and skips inactive accounts', async () => {
    const queue = app.get(NotificationsService);
    const replacement = new NotificationsService(db, app.get(RedisService));
    const campaignId = randomUUID();
    const prefix = randomUUID().slice(0, 8);
    const recipients = Array.from({ length: 52 }, (_, index) => ({
      id: randomUUID(),
      username: 'broadcast-' + prefix + '-' + index,
      email: 'broadcast-' + prefix + '-' + index + '@example.test',
      password: 'not-used',
      nickname: 'Broadcast recipient ' + index,
      enabled: index !== 51,
      emailVerified: true,
      locked: false,
      accountStatus: 'ACTIVE' as const,
      followerCount: 0n, followingCount: 0n, videoCount: 0n,
      createdAt: new Date(), updatedAt: new Date(),
    }));
    const recipientIds = recipients.map((row) => row.id);
    const dedupKey = 'campaign:' + campaignId;
    await db.user.createMany({ data: recipients });
    queue.onModuleDestroy();
    try {
      const body = { id: campaignId, audience: 'all', confirmed: true, content: 'Release notes' };
      await request(outsider, '/admin/notification-campaigns', 'POST', body);
      expect((await db.notificationCampaign.findUniqueOrThrow({ where: { id: campaignId } })).completedAt).toBeNull();
      replacement.onModuleInit();
      let completed = false;
      for (let attempt = 0; attempt < 80 && !completed; attempt++) {
        const campaign = await db.notificationCampaign.findUniqueOrThrow({ where: { id: campaignId } });
        completed = Boolean(campaign.completedAt);
        if (!completed) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(completed).toBe(true);
      await request(outsider, '/admin/notification-campaigns', 'POST', body);
      const notices = await db.notification.findMany({ where: { dedupKey, recipientId: { in: recipientIds } } });
      expect(new Set(notices.map((row) => row.recipientId))).toEqual(new Set(recipientIds.slice(0, 51)));
    } finally {
      replacement.onModuleDestroy();
      await db.notification.deleteMany({ where: { dedupKey } });
      await db.notificationCampaign.deleteMany({ where: { id: campaignId } });
      await db.user.deleteMany({ where: { id: { in: recipientIds } } });
      queue.onModuleInit();
    }
  }, 20000);

  it('deduplicates concurrent sends, pages history and enforces visibility, block and request rules', async () => {
    const [a, b] = await Promise.all([
      api(alice, '/conversations/direct', 'PUT', { peerId: bob }),
      api(bob, '/conversations/direct', 'PUT', { peerId: alice }),
    ]);
    expect(a.id).toBe(b.id);
    expect((await api(bob, '/conversations')).items).toEqual([]);
    const path = '/conversations/' + a.id;
    const send = (
      actor: string,
      content: string,
      id = randomUUID(),
      status = 200,
    ) =>
      api(
        actor,
        path + '/messages',
        'POST',
        { type: 'TEXT', content, clientMessageId: id },
        status,
      );
    const uuid = randomUUID();
    const [first, retry] = await Promise.all([
      send(alice, 'Chào 👋', uuid),
      send(alice, 'Chào 👋', uuid),
    ]);
    expect(first.id).toBe(retry.id);
    await send(alice, 'different body', uuid, 409);
    await send(alice, 'second unapproved request', randomUUID(), 403);
    await api(outsider, path + '/messages', 'GET', undefined, 404);
    expect((await api(bob, '/conversations?box=requests')).items[0].id).toBe(
      a.id,
    );
    await api(bob, path + '/request', 'PATCH', { accept: false });
    await send(alice, 'repeat a declined request', randomUUID(), 403);
    await api(bob, path + '/request', 'PATCH', { accept: true });
    const snapshot = await api(bob, '/conversations');
    const reply = await api(bob, path + '/messages', 'POST', {
      type: 'TEXT',
      content: 'reply',
      clientMessageId: randomUUID(),
      replyToMessageId: first.id,
    });
    expect(reply.quote.content).toBe('Chào 👋');
    await api(alice, path + '/messages/' + first.id + '/revoke', 'PUT');
    expect(
      (await api(bob, path + '/messages')).items.find(
        (item: { id: string }) => item.id === reply.id,
      ).quote,
    ).toBeNull();
    expect((await send(alice, 'Chào 👋', uuid)).content).toBeNull();
    await api(bob, path + '/messages/' + reply.id, 'DELETE');
    expect(
      (await api(alice, path + '/messages')).items.some(
        (item: { id: string }) => item.id === reply.id,
      ),
    ).toBe(true);
    expect(
      (await api(bob, path + '/messages')).items.some(
        (item: { id: string }) => item.id === reply.id,
      ),
    ).toBe(false);
    const enriched = await api(
      bob,
      '/sync?delta=true&conversationId=' + a.id + '&after=' + snapshot.cursor,
    );
    expect(enriched.conversations.map(({ id }: { id: string }) => id)).toEqual([
      a.id,
    ]);
    expect(enriched.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          add: false,
          message: expect.objectContaining({
            id: first.id,
            revokedAt: expect.any(String),
            content: null,
          }),
        }),
        expect.objectContaining({
          message: expect.objectContaining({
            id: reply.id,
            hidden: true,
            content: null,
          }),
        }),
      ]),
    );
    const sidebarOnly = await api(
      bob,
      '/sync?delta=true&after=' + snapshot.cursor,
    );
    expect(sidebarOnly.conversations).toHaveLength(1);
    expect(sidebarOnly.messages).toHaveLength(0);
    for (let index = 0; index < 31; index++)
      await send(alice, 'message ' + index);
    const latest = await api(bob, path + '/messages');
    const older = await api(
      bob,
      path + '/messages?before=' + latest.nextCursor,
    );
    expect(latest.items).toHaveLength(30);
    expect(
      older.items.every(
        (item: { sequence: number }) =>
          item.sequence < Number(latest.nextCursor),
      ),
    ).toBe(true);
    const delta = await api(bob, '/sync?after=' + snapshot.cursor);
    expect(delta.reset).toBe(false);
    expect(delta.items.length).toBeGreaterThan(30);
    const firstDeltaPage = await api(
      bob,
      '/sync?delta=true&conversationId=' + a.id + '&after=' + snapshot.cursor,
    );
    expect(firstDeltaPage.hasMore).toBe(true);
    const finalDeltaPage = await api(
      bob,
      '/sync?delta=true&conversationId=' +
        a.id +
        '&after=' +
        firstDeltaPage.cursor,
    );
    expect(finalDeltaPage.hasMore).toBe(false);
    expect(finalDeltaPage.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          add: true,
          message: expect.objectContaining({ id: latest.items[0].id }),
        }),
      ]),
    );
    await api(bob, path + '/read', 'PUT', {
      sequence: latest.items[0].sequence,
    });
    expect((await api(bob, '/badge')).unread).toBe(0);
    await api(bob, '/blocks/' + alice, 'PUT');
    await send(alice, 'blocked', randomUUID(), 403);
    expect((await api(bob, path)).peerReadSeq).toBeNull();
    await api(bob, '/blocks/' + alice, 'DELETE');
    await api(bob, '/settings', 'PUT', { privacy: 'NOBODY' });
    await send(alice, 'existing conversation is allowed');
    const stranger = await api(outsider, '/conversations/direct', 'PUT', {
      peerId: bob,
    });
    await api(
      outsider,
      '/conversations/' + stranger.id + '/messages',
      'POST',
      {
        type: 'TEXT',
        content: 'new conversation is restricted',
        clientMessageId: randomUUID(),
      },
      403,
    );
  }, 45000);

  it('signals saved changes through Redis and consumes a socket ticket only once', async () => {
    const { ticket } = await api(bob, '/ws-ticket', 'POST');
    const target = origin.replace(/^http/, 'ws') + '/chat/ws';
    const browserOrigin = 'http://localhost:5174';
    const socket = new WebSocket(target, { origin: browserOrigin });
    try {
      const events: {
        type: string;
        online?: boolean;
        lastSeen?: string;
        version?: string;
      }[] = [];
      socket.on('message', (data) => events.push(JSON.parse(data.toString())));
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      socket.send(JSON.stringify({ type: 'auth', ticket }));
      await waitFor(() => events.some(({ type }) => type === 'ready'));
      const duplicate = new WebSocket(target);
      try {
        await new Promise<void>((resolve, reject) => {
          duplicate.once('open', resolve);
          duplicate.once('error', reject);
        });
        const closed = new Promise<number>((resolve) =>
          duplicate.once('close', resolve),
        );
        duplicate.send(JSON.stringify({ type: 'auth', ticket }));
        await expect(closed).resolves.toBe(1008);
      } finally {
        duplicate.terminate();
      }
      const row = await api(alice, '/conversations/direct', 'PUT', {
        peerId: bob,
      });
      await api(alice, '/conversations/' + row.id + '/messages', 'POST', {
        type: 'TEXT',
        content: 'realtime',
        clientMessageId: randomUUID(),
      });
      await waitFor(() => events.some(({ type }) => type === 'change'));
      const { ticket: aliceTicket } = await api(alice, '/ws-ticket', 'POST');
      const sender = new WebSocket(target, { origin: browserOrigin });
      try {
        const senderEvents: { type: string; conversationId?: string }[] = [];
        sender.on('message', (data) =>
          senderEvents.push(JSON.parse(data.toString())),
        );
        await new Promise<void>((resolve, reject) => {
          sender.once('open', resolve);
          sender.once('error', reject);
        });
        sender.send(JSON.stringify({ type: 'auth', ticket: aliceTicket }));
        await waitFor(() => senderEvents.some(({ type }) => type === 'ready'));
        sender.send(JSON.stringify({ type: 'typing', conversationId: row.id }));
        await waitFor(() => events.some(({ type }) => type === 'typing'));
        expect(events).toContainEqual({
          type: 'typing',
          conversationId: row.id,
        });
        expect(senderEvents.some(({ type }) => type === 'typing')).toBe(false);
        const presence = app.get(ChatPresence);
        sender.send(JSON.stringify({ type: 'heartbeat', foreground: true }));
        await waitFor(() =>
          events.some(
            ({ type, online }) => type === 'presence' && online === true,
          ),
        );
        const firstPresence = events.find(({ type }) => type === 'presence');
        await presence.update(alice, 'second-device', true);
        expect(events.filter(({ type }) => type === 'presence')).toHaveLength(
          1,
        );
        sender.send(JSON.stringify({ type: 'heartbeat', foreground: false }));
        const redis = app.get(RedisService).client;
        for (let round = 0; round < 100; round++) {
          if ((await redis.zcard('chat:online:' + alice)) === 1) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect((await api(bob, '/presence?ids=' + row.id))[0].online).toBe(
          true,
        );
        expect(await api(outsider, '/presence?ids=' + row.id)).toEqual([]);
        await presence.update(alice, 'second-device', false);
        await waitFor(() =>
          events.some(
            ({ type, online }) => type === 'presence' && online === false,
          ),
        );
        const offline = events.find(
          ({ type, online }) => type === 'presence' && online === false,
        );
        expect(offline?.lastSeen).toEqual(expect.any(String));
        expect(BigInt(offline!.version!)).toBeGreaterThan(
          BigInt(firstPresence!.version!),
        );

        await presence.update(alice, 'expired-device', true);
        await waitFor(
          () =>
            events.filter(
              ({ type, online }) => type === 'presence' && online === true,
            ).length === 2,
        );
        await redis
          .multi()
          .zadd('chat:online:' + alice, Date.now() - 1, 'expired-device')
          .zadd('chat:presence:deadlines', Date.now() - 1, alice)
          .exec();
        await waitFor(
          () =>
            events.filter(
              ({ type, online }) => type === 'presence' && online === false,
            ).length === 2,
        );
      } finally {
        sender.terminate();
      }
      const external = new WebSocket(target, {
        origin: 'https://untrusted.example',
      });
      try {
        const rejected = new Promise<number | undefined>((resolve) => {
          external.once('unexpected-response', (_request, response) =>
            resolve(response.statusCode),
          );
          external.once('error', () => resolve(undefined));
        });
        await expect(rejected).resolves.toBe(403);
      } finally {
        external.terminate();
      }
    } finally {
      socket.terminate();
    }
  }, 15000);

  const mediaTest = process.env.CHAT_TEST_MEDIA === 'true' ? it : it.skip;
  mediaTest('publishes a video with a library sound through the upload API', async () => {
    const storage = app.get(StorageService);
    if (!(await storage.client.bucketExists(storage.bucket)))
      await storage.client.makeBucket(storage.bucket);
    const dir = mkdtempSync(join(tmpdir(), 'flashreel-library-test-'));
    const title = 'Integration sound ' + randomUUID();
    let soundId: string | undefined;
    let videoId: string | undefined;
    async function multipart(actor: string, path: string, body: FormData, status = 200) {
      const response = await fetch(origin + path, {
        method: 'POST', headers: { Authorization: 'Bearer ' + access.get(actor) }, body,
      });
      const result = await response.json();
      if (response.status !== status) throw new Error(path + ': ' + JSON.stringify(result));
      return result.result;
    }
    try {
      const audioPath = join(dir, 'tone.wav');
      const videoPath = join(dir, 'clip.mp4');
      const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
      await Promise.all([
        promisify(execFile)(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1', audioPath]),
        promisify(execFile)(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=96x96:r=12:d=5', '-c:v', 'libx264', videoPath]),
      ]);
      const soundForm = new FormData();
      soundForm.append('title', title);
      soundForm.append('file', new Blob([readFileSync(audioPath)], { type: 'audio/wav' }), 'tone.wav');
      await multipart(alice, '/admin/sounds', soundForm, 403);
      const sound = await multipart(outsider, '/admin/sounds', soundForm);
      soundId = sound.id;
      const libraryPath = '/sounds?q=' + encodeURIComponent(title);
      expect((await request(alice, libraryPath)).data).toEqual([expect.objectContaining({ id: soundId })]);
      const preview = await fetch(origin + '/sounds/' + soundId + '/preview', {
        headers: { Authorization: 'Bearer ' + access.get(alice) },
      });
      expect(preview.status).toBe(200);
      expect(preview.headers.get('content-type')).toMatch(/^audio\/mpeg/);
      expect((await preview.arrayBuffer()).byteLength).toBeGreaterThan(0);

      const videoForm = new FormData();
      videoForm.append('title', title);
      videoForm.append('videoFile', new Blob([readFileSync(videoPath)], { type: 'video/mp4' }), 'clip.mp4');
      videoForm.append('soundId', sound.id);
      videoForm.append('originalVolume', '0');
      videoForm.append('musicVolume', '60');
      videoId = (await multipart(alice, '/videos', videoForm)).id;
      expect(await db.video.findUnique({ where: { id: videoId } })).toMatchObject({
        status: 'REVIEWING', soundId, originalVolume: 0, musicVolume: 60,
      });
      await request(outsider, '/admin/sounds/' + soundId, 'PATCH', { enabled: false });
      expect((await request(alice, libraryPath)).data).toEqual([]);
      await multipart(alice, '/videos', videoForm, 404);
    } finally {
      if (videoId) {
        const video = await db.video.delete({ where: { id: videoId } });
        await db.user.update({ where: { id: alice }, data: { videoCount: { decrement: 1 } } });
        for (const url of [video.videoUrl, video.coverUrl]) {
          if (url) await storage.client.removeObject(storage.bucket, decodeURIComponent(new URL(url).pathname.slice(storage.bucket.length + 2)));
        }
      }
      if (soundId) {
        const sound = await db.sound.delete({ where: { id: soundId } });
        await storage.client.removeObject(storage.bucket, sound.objectKey);
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  mediaTest(
    'streams a private attachment and invalidates existing tickets after recall',
    async () => {
      const store = app.get(StorageService);
      if (!(await store.client.bucketExists(store.bucket)))
        await store.client.makeBucket(store.bucket);
      const row = await api(alice, '/conversations/direct', 'PUT', {
        peerId: bob,
      });
      const path = '/conversations/' + row.id;
      const id = randomUUID();
      const file = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+bso4AAAAASUVORK5CYII=',
        'base64',
      );
      const form = new FormData();
      form.append('file', new Blob([file], { type: 'image/png' }), 'pixel.png');
      const response = await fetch(
        origin + '/chat' + path + '/attachments/' + id,
        {
          method: 'PUT',
          headers: { Authorization: 'Bearer ' + access.get(alice) },
          body: form,
        },
      );
      expect(response.status).toBe(200);
      const message = await api(alice, path + '/messages', 'POST', {
        type: 'IMAGE',
        attachmentId: id,
        clientMessageId: id,
      });
      await api(
        outsider,
        '/attachments/' + id + '/ticket',
        'POST',
        undefined,
        404,
      );
      const ticket = await api(bob, '/attachments/' + id + '/ticket', 'POST');
      const part = await fetch(origin + ticket.url, {
        headers: { Range: 'bytes=0-7' },
      });
      expect(part.status).toBe(206);
      expect(Buffer.from(await part.arrayBuffer())).toEqual(
        file.subarray(0, 8),
      );
      await api(alice, path + '/messages/' + message.id + '/revoke', 'PUT');
      expect((await fetch(origin + ticket.url)).status).toBe(404);

      const directory = mkdtempSync(join(tmpdir(), 'flashreel-video-test-'));
      try {
        const input = join(directory, 'test.mov');
        await promisify(execFile)(
          process.env.FFMPEG_PATH ?? 'ffmpeg',
          [
            '-v',
            'error',
            '-f',
            'lavfi',
            '-i',
            'color=c=blue:s=32x32:d=1',
            '-c:v',
            'mpeg4',
            input,
          ],
          { timeout: 10000 },
        );
        const videoId = randomUUID();
        const videoForm = new FormData();
        videoForm.append(
          'file',
          new Blob([readFileSync(input)], { type: 'video/quicktime' }),
          'test.mov',
        );
        const video = await fetch(
          origin + '/chat' + path + '/attachments/' + videoId,
          {
            method: 'PUT',
            headers: {
              Authorization: 'Bearer ' + access.get(alice),
              Connection: 'close',
            },
            body: videoForm,
          },
        ).catch((cause: unknown) => {
          throw new Error('Video upload request failed', { cause });
        });
        expect(await video.json()).toMatchObject({
          result: { contentType: 'video/mp4' },
        });
        await api(alice, path + '/messages', 'POST', {
          type: 'VIDEO',
          attachmentId: videoId,
          clientMessageId: videoId,
        });
        const playback = await api(
          bob,
          '/attachments/' + videoId + '/ticket',
          'POST',
        );
        const stream = await fetch(origin + playback.url, {
          headers: { Range: 'bytes=0-31', Connection: 'close' },
        });
        expect(stream.status).toBe(206);
        expect(stream.headers.get('content-type')).toBe('video/mp4');
        expect(
          Buffer.from(await stream.arrayBuffer()).toString('ascii', 4, 8),
        ).toBe('ftyp');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    15000,
  );
  it('retains push delivery state across worker instances and removes an expired device', async () => {
    app.get(ChatPush).onModuleDestroy();
    const makeWorker = () =>
      new ChatPush(
        app.get(ChatService),
        db,
        app.get(RedisService),
        app.get(StorageService),
        app.get(ConfigService),
      ) as unknown as {
        tick(): Promise<void>;
        notify(device: { id: string }): Promise<void>;
      };
    const good = await api(bob, '/push/devices', 'PUT', {
      kind: 'FCM',
      endpoint: 'active-' + randomUUID(),
    });
    const expired = await api(bob, '/push/devices', 'PUT', {
      kind: 'FCM',
      endpoint: 'expired-' + randomUUID(),
    });
    const row = await api(alice, '/conversations/direct', 'PUT', {
      peerId: bob,
    });
    const path = '/conversations/' + row.id;
    await api(bob, path + '/mute', 'PUT', { muted: true });
    await db.chatEvent.updateMany({
      where: { userId: bob, pushAfter: { not: null } },
      data: { pushAfter: null },
    });
    const worker = makeWorker();
    const notify = jest
      .spyOn(worker, 'notify')
      .mockImplementation(async ({ id }) => {
        if (id === expired.id)
          throw Object.assign(new Error('Expired device'), { statusCode: 410 });
      });
    const muted = await api(alice, path + '/messages', 'POST', {
      clientMessageId: randomUUID(),
      type: 'TEXT',
      content: 'muted',
    });
    await worker.tick();
    expect(notify).not.toHaveBeenCalled();
    expect(
      await db.chatEvent.count({
        where: { pushMessageId: muted.id, pushAfter: { not: null } },
      }),
    ).toBe(0);
    await api(bob, path + '/mute', 'PUT', { muted: false });
    const pending = await api(alice, path + '/messages', 'POST', {
      clientMessageId: randomUUID(),
      type: 'TEXT',
      content: 'offline',
    });
    await worker.tick();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(
      await db.chatPushDevice.findUnique({ where: { id: expired.id } }),
    ).toBeNull();
    expect(
      await db.chatPushDelivery.findUnique({
        where: {
          messageId_deviceId: { messageId: pending.id, deviceId: good.id },
        },
      }),
    ).not.toBeNull();
    await db.chatEvent.updateMany({
      where: { pushMessageId: pending.id },
      data: { pushAfter: new Date() },
    });
    const restarted = makeWorker();
    const resend = jest.spyOn(restarted, 'notify').mockResolvedValue(undefined);
    await restarted.tick();
    expect(resend).not.toHaveBeenCalled();
  }, 15000);
});

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 175; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Expected WebSocket frame did not arrive');
}
