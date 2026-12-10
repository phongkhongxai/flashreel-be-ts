import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma, type Notification } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { RedisService } from '../../infrastructure/redis/redis.service.js';
import { serializable } from '../../infrastructure/database/transaction.js';
import { AuthError } from '../auth/auth-error.js';

class NotificationError extends AuthError {
  constructor(message: string, status = 400) {
    super(1040, message, status);
  }
}

type Tx = Prisma.TransactionClient;
const categories = {
  COMMENT: 'comments',
  REPLY: 'comments',
  MENTION: 'mentions',
  REEL_LIKE: 'likes',
  COMMENT_LIKE: 'likes',
  REPLY_LIKE: 'likes',
  MESSAGE: 'messages',
  FOLLOW: 'followers',
  APPROVED: 'other',
  REJECTED: 'other',
  TAKEN_DOWN: 'other',
  SYSTEM: 'other',
};
type Kind = keyof typeof categories;
const active = { enabled: true, accountStatus: 'ACTIVE' } as const;

export async function enqueueNotification(
  tx: Tx,
  event: {
    recipientId: string;
    actorId?: string;
    kind: Kind;
    dedupKey: string;
    videoId?: string;
    commentId?: string;
    conversationId?: string;
    content?: string;
  },
) {
  if (event.actorId === event.recipientId) return 0;
  const { recipientId, actorId } = event;
  const recipient = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE id=${recipientId} AND enabled=true AND account_status='ACTIVE' FOR UPDATE
  `;
  if (!recipient.length) return 0;
  if (
    actorId &&
    (await tx.chatBlock.findFirst({
      where: {
        OR: [
          { blockerId: actorId, blockedId: recipientId },
          { blockerId: recipientId, blockedId: actorId },
        ],
      },
    }))
  )
    return 0;
  return (
    await tx.notification.createMany({
      data: [{ ...event, category: categories[event.kind] }],
      skipDuplicates: true,
    })
  ).count;
}

function cursor(value: string) {
  if (!/^\d{1,19}$/.test(value) || BigInt(value) > 9223372036854775807n)
    throw new NotificationError('Invalid notification cursor');
  return BigInt(value);
}

@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private processing = false;
  private readonly logger = new Logger(NotificationsService.name);
  constructor(
    private readonly db: PrismaService,
    private readonly redis: RedisService,
  ) {}
  onModuleInit() {
    this.timer = setInterval(() => {
      void this.tick();
    }, 750);
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async destination(row: Notification) {
    if (row.kind === 'SYSTEM') return null;
    if (row.conversationId) {
      const chat = await this.db.chatConversation.findFirst({
        where: {
          id: row.conversationId,
          status: { in: ['ACCEPTED', 'PENDING'] },
          OR: [{ userLowId: row.recipientId }, { userHighId: row.recipientId }],
        },
        select: { id: true },
      });
      return chat ? { type: 'chat', id: chat.id } : null;
    }
    if (row.kind === 'FOLLOW' && row.actorId) {
      const actor = await this.db.user.findFirst({
        where: { id: row.actorId, ...active },
        select: { id: true },
      });
      return actor ? { type: 'profile', id: actor.id } : null;
    }
    if (!row.videoId) return null;
    const video = await this.db.video.findUnique({
      where: { id: row.videoId },
      select: { id: true, authorId: true, status: true, coverUrl: true },
    });
    if (!video) return null;
    if (
      ['APPROVED', 'REJECTED', 'TAKEN_DOWN'].includes(row.kind) &&
      video.authorId === row.recipientId
    )
      return { type: 'own-video', id: video.id };
    if (video.status !== 'APPROVED') return null;
    if (
      row.commentId &&
      !(await this.db.videoComment.findFirst({
        where: { id: row.commentId, videoId: video.id, status: 'VISIBLE' },
        select: { id: true },
      }))
    )
      return null;
    return {
      type: 'reel',
      id: video.id,
      authorId: video.authorId,
      commentId: row.commentId,
      thumbnail: video.coverUrl ? '/videos/' + video.id + '/cover' : null,
    };
  }

  async list(recipientId: string, category = 'all', before?: string) {
    if (category !== 'all' && !Object.values(categories).includes(category))
      throw new NotificationError('Invalid notification filter');
    const rows = await this.db.notification.findMany({
      where: {
        recipientId,
        ...(category !== 'all' && { category }),
        ...(before && { id: { lt: cursor(before) } }),
      },
      orderBy: { id: 'desc' },
      take: 31,
    });
    const data = await Promise.all(
      rows.slice(0, 30).map(async (row) => {
        const actor =
          row.actorId && row.category !== 'other'
            ? await this.db.user.findUnique({
                where: { id: row.actorId },
                select: {
                  id: true,
                  username: true,
                  nickname: true,
                  avatarUrl: true,
                },
              })
            : null;
        const destination = await this.destination(row);
        return {
          id: String(row.id),
          kind: row.kind,
          category: row.category,
          content: row.content,
          createdAt: row.createdAt,
          readAt: row.readAt,
          actor: actor && {
            ...actor,
            avatarUrl: actor.avatarUrl
              ? '/users/' + actor.id + '/avatar'
              : null,
          },
          unavailable: row.kind !== 'SYSTEM' && !destination,
          destination,
        };
      }),
    );
    return {
      data,
      hasNext: rows.length > 30,
      nextCursor: rows.length > 30 ? String(rows[29].id) : null,
    };
  }

  async unread(recipientId: string) {
    return {
      count: await this.db.notification.count({
        where: { recipientId, readAt: null },
      }),
    };
  }

  async open(recipientId: string, id: string) {
    const row = await this.db.notification.findFirst({
      where: { id: cursor(id), recipientId },
    });
    if (!row) throw new NotificationError('Notification not found', 404);
    const readAt = row.readAt ?? new Date();
    if (!row.readAt) {
      const updated = await this.db.notification.updateMany({
        where: { id: row.id, recipientId, readAt: null },
        data: { readAt, pending: true },
      });
      if (!updated.count)
        return {
          readAt: (
            await this.db.notification.findUniqueOrThrow({
              where: { id: row.id },
            })
          ).readAt,
          destination: await this.destination(row),
        };
    }
    return { readAt, destination: await this.destination(row) };
  }

  async readAll(recipientId: string) {
    return serializable(this.db, async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id=${recipientId} FOR UPDATE`;
      const latest = await tx.notification.findFirst({
        where: { recipientId, readAt: null },
        orderBy: { id: 'desc' },
        select: { id: true },
      });
      const readAt = new Date();
      if (latest) {
        await tx.notification.updateMany({
          where: { recipientId, id: { lte: latest.id }, readAt: null },
          data: { readAt },
        });
        await tx.notification.update({
          where: { id: latest.id },
          data: { pending: true },
        });
      }
      return { readAt, through: String(latest?.id ?? 0n) };
    });
  }

  async campaign(
    adminId: string,
    body: {
      id: string;
      content: string;
      recipientId?: string;
      audience: string;
      confirmed?: boolean;
    },
  ) {
    if (
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(body.id ?? '') ||
      typeof body.content !== 'string' ||
      !body.content.trim() ||
      body.content.trim().length > 500 ||
      !['all', 'user'].includes(body.audience)
    )
      throw new NotificationError('Invalid notification campaign');
    if (body.audience === 'all' && body.confirmed !== true)
      throw new NotificationError('Confirm sending to all active accounts');
    let recipientId: string | null = null;
    if (body.audience === 'user') {
      const user = await this.db.user.findFirst({
        where: { id: body.recipientId ?? '', ...active },
        select: { id: true },
      });
      if (!user || user.id === adminId)
        throw new NotificationError('Recipient not found', 404);
      recipientId = user.id;
    }
    const content = body.content.trim();
    const row = await this.db.notificationCampaign.upsert({
      where: { id: body.id },
      update: {},
      create: { id: body.id, adminId, recipientId, content },
    });
    if (
      row.adminId !== adminId ||
      row.recipientId !== recipientId ||
      row.content !== content
    )
      throw new NotificationError('Campaign ID already used', 409);
    return row;
  }

  campaigns(adminId: string) {
    return this.db.notificationCampaign.findMany({
      where: { adminId },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
  }

  recipients(adminId: string, prefix?: string) {
    if (!prefix?.trim() || prefix.length > 50) return [];
    return this.db.user.findMany({
      where: {
        ...active,
        id: { not: adminId },
        username: { startsWith: prefix.trim() },
      },
      orderBy: { username: 'asc' },
      take: 10,
      select: { id: true, username: true, nickname: true },
    });
  }

  private async batch() {
    await serializable(this.db, async (tx) => {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM notification_campaigns WHERE completed_at IS NULL ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
      `;
      if (!locked) return;
      const campaign = await tx.notificationCampaign.findUniqueOrThrow({
        where: { id: locked.id },
      });
      const recipients = await tx.user.findMany({
        where: {
          ...active,
          createdAt: { lte: campaign.createdAt },
          id: {
            ...(campaign.recipientId && { equals: campaign.recipientId }),
            ...(campaign.cursor && { gt: campaign.cursor }),
          },
        },
        orderBy: { id: 'asc' },
        take: 50,
        select: { id: true },
      });
      let delivered = 0;
      for (const { id } of recipients)
        delivered += await enqueueNotification(tx, {
          recipientId: id,
          actorId: campaign.adminId,
          kind: 'SYSTEM',
          content: campaign.content,
          dedupKey: 'campaign:' + campaign.id,
        });
      await tx.notificationCampaign.update({
        where: { id: campaign.id },
        data: {
          cursor: recipients.at(-1)?.id ?? campaign.cursor,
          delivered: { increment: delivered },
          ...(recipients.length < 50 && { completedAt: new Date() }),
        },
      });
    });
  }

  private async tick() {
    if (this.processing) return;
    this.processing = true;
    try {
      const pending = await this.db.notification.findMany({
        where: { pending: true },
        take: 100,
        orderBy: { id: 'asc' },
        select: { id: true, recipientId: true, readAt: true },
      });
      for (const recipientId of new Set(
        pending.map((row) => row.recipientId),
      )) {
        await this.redis.client.publish('notifications:change', recipientId);
        await this.db.notification.updateMany({
          where: {
            OR: pending
              .filter((row) => row.recipientId === recipientId)
              .map(({ id, readAt }) => ({ id, readAt })),
          },
          data: { pending: false },
        });
      }
      await this.batch();
    } catch (error) {
      this.logger.warn(
        'Notification worker will retry',
        error instanceof Error ? error.name : 'Unknown error',
      );
    } finally {
      this.processing = false;
    }
  }
}
