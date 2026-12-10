import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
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
    await app.init();
    await app.get(ChatSocket).attach(app.getHttpServer());
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
    db = app.get(PrismaService);
    const tokenService = app.get(TokenService);
    [alice, bob, outsider] = await Promise.all(
      ['alice', 'bob', 'outsider'].map(async (name) => {
        const username = name + '-' + randomUUID().slice(0, 8);
        const record = await db.user.create({
          data: {
            username,
            email: username + '@example.test',
            password: 'not-used',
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
          },
        });
        const pair = await tokenService.issue({
          id: record.id,
          username,
          scope: '',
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
    const response = await fetch(origin + '/chat' + path, {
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
