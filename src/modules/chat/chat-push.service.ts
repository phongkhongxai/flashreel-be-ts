import { createHash, createSign, randomUUID } from 'node:crypto';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sendNotification } from 'web-push';
import type { ChatEvent, ChatPushDevice } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { RedisService } from '../../infrastructure/redis/redis.service.js';
import { StorageService } from '../../infrastructure/storage/storage.service.js';
import { ChatError, ChatService } from './chat.service.js';

type Credentials = {
  project_id: string;
  client_email: string;
  private_key: string;
};
type WebKeys = { p256dh: string; auth: string };
const pushHosts = new Set([
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
  'wns2-par02p.notify.windows.com',
]);
const day = 86400000;

@Injectable()
export class ChatPush implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private nextCleanup = 0;
  private busy = false;
  private googleToken?: { value: string; expires: number };
  private credentials?: Credentials;
  private readonly logger = new Logger(ChatPush.name);

  constructor(
    private readonly chat: ChatService,
    private readonly db: PrismaService,
    private readonly redis: RedisService,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    if (!this.chat.enabled()) return;
    const credentials = this.config.get<string>('CHAT_FCM_SERVICE_ACCOUNT');
    if (credentials) this.credentials = JSON.parse(credentials) as Credentials;
    this.timer = setInterval(() => {
      void this.tick();
    }, 3000);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  vapidPublicKey() {
    return this.config.get<string>('CHAT_VAPID_PUBLIC_KEY') ?? null;
  }

  async register(userId: string, body: Record<string, unknown>) {
    const { kind, endpoint } = body;
    if (
      (kind !== 'WEB' && kind !== 'FCM') ||
      typeof endpoint !== 'string' ||
      !endpoint ||
      endpoint.length > 2048
    )
      throw new ChatError('Invalid push subscription');
    let keys: WebKeys | undefined;
    if (kind === 'WEB') {
      let url: URL;
      try {
        url = new URL(endpoint);
      } catch {
        throw new ChatError('Invalid push endpoint');
      }
      if (
        url.protocol !== 'https:' ||
        url.port ||
        url.username ||
        url.password ||
        url.hash ||
        !(
          pushHosts.has(url.hostname) ||
          url.hostname.endsWith('.notify.windows.com')
        )
      )
        throw new ChatError('Unsupported push endpoint');
      const part = body.keys as Partial<WebKeys> | undefined;
      if (
        !part ||
        typeof part.p256dh !== 'string' ||
        typeof part.auth !== 'string' ||
        !/^[A-Za-z0-9_-]{87}$/.test(part.p256dh) ||
        !/^[A-Za-z0-9_-]{22}$/.test(part.auth)
      )
        throw new ChatError('Invalid push subscription keys');
      keys = { p256dh: part.p256dh, auth: part.auth };
    } else if (!/^[A-Za-z0-9:_-]+$/.test(endpoint))
      throw new ChatError('Invalid device token');
    const endpointHash = createHash('sha256').update(endpoint).digest('hex');
    const data = { userId, kind, endpoint, keys };
    const device = await this.db.chatPushDevice.upsert({
      where: { endpointHash },
      update: data,
      create: { ...data, endpointHash },
    });
    return { id: device.id };
  }

  async remove(userId: string, id: string) {
    await this.db.chatPushDevice.deleteMany({ where: { userId, id } });
    return { success: true };
  }

  private async accessToken(account: Credentials) {
    if (this.googleToken && this.googleToken.expires > Date.now() + 60000)
      return this.googleToken.value;
    const now = Math.floor(Date.now() / 1000);
    const tokenEndpoint = 'https://oauth2.googleapis.com/token';
    const encode = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const data =
      encode({ alg: 'RS256', typ: 'JWT' }) +
      '.' +
      encode({
        iss: account.client_email,
        aud: tokenEndpoint,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        iat: now,
        exp: now + 3600,
      });
    const signed = createSign('RSA-SHA256')
      .update(data)
      .sign(account.private_key, 'base64url');
    const response = await fetch(tokenEndpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: data + '.' + signed,
      }),
    });
    if (!response.ok) throw new Error('FCM authorization failed');
    const result = (await response.json()) as {
      access_token: string;
      expires_in: number;
    };
    this.googleToken = {
      value: result.access_token,
      expires: Date.now() + result.expires_in * 1000,
    };
    return result.access_token;
  }

  private async notify(
    device: ChatPushDevice,
    conversationId: string,
    messageId: string,
    pending: boolean,
  ) {
    const payload = { conversationId, messageId, request: String(pending) };
    if (device.kind === 'WEB') {
      const publicKey = this.vapidPublicKey();
      const privateKey = this.config.get<string>('CHAT_VAPID_PRIVATE_KEY');
      const subject = this.config.get<string>('CHAT_VAPID_SUBJECT');
      if (!publicKey || !privateKey || !subject) return;
      await sendNotification(
        { endpoint: device.endpoint, keys: device.keys as WebKeys },
        JSON.stringify(payload),
        {
          TTL: 300,
          timeout: 10000,
          vapidDetails: { publicKey, privateKey, subject },
        },
      );
      return;
    }
    if (!this.credentials) return;
    const account = this.credentials;
    const token = await this.accessToken(account);
    const response = await fetch(
      'https://fcm.googleapis.com/v1/projects/' +
        encodeURIComponent(account.project_id) +
        '/messages:send',
      {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token: device.endpoint,
            data: payload,
            android: { priority: 'HIGH', ttl: '300s' },
          },
        }),
      },
    );
    if (!response.ok) {
      const result = (await response.json().catch(() => null)) as {
        error?: { details?: { errorCode?: string }[] };
      } | null;
      const invalid = result?.error?.details?.some(
        (detail) => detail.errorCode === 'UNREGISTERED',
      );
      throw Object.assign(new Error('FCM delivery failed'), {
        statusCode: invalid ? 410 : 503,
      });
    }
  }

  private async deliver(event: ChatEvent) {
    const { userId, pushMessageId, conversationId } = event;
    if (!this.chat.enabled(userId)) return;
    const [message, member, row, recipient, online] = await Promise.all([
      this.db.chatMessage.findFirst({
        where: {
          id: pushMessageId ?? '',
          revokedAt: null,
          hiddenFor: { none: { userId } },
        },
      }),
      this.db.chatMember.findUnique({
        where: { conversationId_userId: { conversationId, userId } },
      }),
      this.db.chatConversation.findUnique({ where: { id: conversationId } }),
      this.db.user.findFirst({
        where: { id: userId, accountStatus: 'ACTIVE', enabled: true },
      }),
      this.redis.client.zcount('chat:online:' + userId, Date.now() + 1, '+inf'),
    ]);
    if (
      !message ||
      !member ||
      !row ||
      !recipient ||
      member.muted ||
      member.lastReadSeq >= message.sequence ||
      Number(online) > 0 ||
      row.status === 'REJECTED' ||
      (await this.chat.blocked(this.db, userId, message.senderId)).blocked
    )
      return;
    const devices = await this.db.chatPushDevice.findMany({
      where: { userId },
    });
    for (const device of devices) {
      const key = { messageId: message.id, deviceId: device.id };
      if (
        await this.db.chatPushDelivery.findUnique({
          where: { messageId_deviceId: key },
        })
      )
        continue;
      try {
        await this.notify(
          device,
          conversationId,
          message.id,
          row.status === 'PENDING',
        );
        await this.db.chatPushDelivery.upsert({
          where: { messageId_deviceId: key },
          create: key,
          update: {},
        });
      } catch (error) {
        const code = (error as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410)
          await this.db.chatPushDevice.deleteMany({
            where: { id: device.id, endpointHash: device.endpointHash, userId },
          });
        else throw error;
      }
    }
  }

  private async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const events = await this.db.chatEvent.findMany({
        where: { pushAfter: { lte: new Date() } },
        orderBy: { pushAfter: 'asc' },
        take: 20,
      });
      let completed = 0;
      let rescheduled = 0;
      for (const event of events) {
        const key = 'chat:push:' + event.userId + ':' + event.id;
        const lock = randomUUID();
        if (!(await this.redis.client.set(key, lock, 'PX', 300000, 'NX')))
          continue;
        try {
          const where = { userId_id: { userId: event.userId, id: event.id } };
          const fresh = await this.db.chatEvent.findUnique({ where });
          if (!fresh?.pushAfter || fresh.pushAfter > new Date()) continue;
          let retry: Date | null = null;
          try {
            if (Date.now() - fresh.createdAt.getTime() < 3600000)
              await this.deliver(fresh);
          } catch {
            if (fresh.pushAttempts < 5)
              retry = new Date(Date.now() + 15000 * 2 ** fresh.pushAttempts);
            this.logger.warn('Chat push delivery failed');
          }
          await this.db.chatEvent.update({
            where,
            data: { pushAttempts: { increment: 1 }, pushAfter: retry },
          });
          if (retry) rescheduled++;
          else completed++;
        } finally {
          await this.redis.client.eval(
            "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end",
            1,
            key,
            lock,
          );
        }
      }
      if (events.length)
        this.logger.log({
          operation: 'push',
          queuedBatch: events.length,
          completed,
          rescheduled,
        });
      if (Date.now() >= this.nextCleanup) {
        const expiration = new Date(Date.now() - 30 * day);
        await this.db.chatEvent.deleteMany({
          where: { createdAt: { lt: expiration } },
        });
        await this.db.chatPushDelivery.deleteMany({
          where: { createdAt: { lt: expiration } },
        });
        const expired = await this.db.$queryRaw<
          { id: string; storage_key: string }[]
        >`
          SELECT a.id, a.storage_key FROM chat_attachments a
          WHERE a.created_at < ${new Date(Date.now() - day)}
          AND NOT EXISTS (SELECT 1 FROM chat_messages m WHERE m.attachment_id = a.id AND m.revoked_at IS NULL)
          LIMIT 100
        `;
        for (const object of expired) {
          await this.db.$transaction(async (tx) => {
            const row = await tx.$queryRaw<
              { id: string }[]
            >`SELECT id FROM chat_attachments WHERE id = ${object.id} FOR UPDATE`;
            if (
              !row.length ||
              (await tx.chatMessage.findFirst({
                where: { attachmentId: object.id, revokedAt: null },
                select: { id: true },
              }))
            )
              return;
            await this.storage.client.removeObject(
              this.storage.bucket,
              object.storage_key,
            );
            await tx.chatAttachment.delete({ where: { id: object.id } });
          });
        }
        this.nextCleanup = Date.now() + 3600000;
      }
    } catch {
      this.logger.warn('Chat background processing failed');
    } finally {
      this.busy = false;
    }
  }
}
