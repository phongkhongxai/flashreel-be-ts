import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Prisma,
  type ChatConversation,
  type ChatMessage,
} from '@prisma/client';
import { AuthError } from '../auth/auth-error.js';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { serializable } from '../../infrastructure/database/transaction.js';
import { RedisService } from '../../infrastructure/redis/redis.service.js';
import { ChatPresence } from './chat-presence.service.js';
import { enqueueNotification } from '../notifications/notifications.service.js';

type Tx = Prisma.TransactionClient;
type Body = Record<string, unknown>;

export class ChatError extends AuthError {
  constructor(message: string, status = 400) {
    super(2300, message, status);
  }
}

export function chatId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9-]{1,36}$/i.test(value))
    throw new ChatError('Invalid identifier');
  return value;
}

function clientId(value: unknown): string {
  const id = chatId(value);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  )
    throw new ChatError('Invalid client message UUID');
  return id.toLowerCase();
}

function pair(userId: string, peerId: string) {
  if (userId.toLowerCase() === peerId.toLowerCase())
    throw new ChatError('You cannot message yourself');
  const [userLowId, userHighId] = [userId, peerId].sort();
  return { userLowId, userHighId };
}

function sequence(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number')
    throw new ChatError('Invalid sequence');
  if (!/^\d{1,10}$/.test(String(value)) || Number(value) > 2147483647)
    throw new ChatError('Invalid sequence');
  return Number(value);
}

function visible(userId: string) {
  return { hiddenFor: { none: { userId } } };
}

const retention = 30 * 24 * 60 * 60 * 1000;

@Injectable()
export class ChatService {
  constructor(
    private readonly db: PrismaService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
    private readonly presence: ChatPresence,
  ) {}

  enabled(userId?: string) {
    if (this.config.get('CHAT_ENABLED') !== 'true') return false;
    const ids = this.config.get<string>('CHAT_ALLOWED_USER_IDS');
    return (
      !userId ||
      !ids?.trim() ||
      ids.split(',').some((id) => id.trim() === userId)
    );
  }

  async getConversation(tx: Tx, userId: string, id: string, lock = false) {
    if (lock) {
      await tx.$queryRaw`SELECT id FROM chat_conversations
        WHERE id = ${id} AND (user_low_id = ${userId} OR user_high_id = ${userId}) FOR UPDATE`;
    }
    const conversation = await tx.chatConversation.findFirst({
      where: { id, OR: [{ userLowId: userId }, { userHighId: userId }] },
    });
    if (!conversation) throw new ChatError('Conversation not found', 404);
    return conversation;
  }

  peer(conversation: ChatConversation, userId: string) {
    return conversation.userLowId === userId
      ? conversation.userHighId
      : conversation.userLowId;
  }

  async blocked(tx: Tx, userId: string, peerId: string) {
    const rows = await tx.chatBlock.findMany({
      where: {
        OR: [
          { blockerId: userId, blockedId: peerId },
          { blockerId: peerId, blockedId: userId },
        ],
      },
    });
    return {
      blocked: rows.length > 0,
      blockedByMe: rows.some((row) => row.blockerId === userId),
    };
  }

  private async update(
    userIds: string[],
    callback: (tx: Tx) => Promise<{
      conversationId: string;
      type?: string;
      messageId?: string;
      push?: { userId: string; messageId: string };
    }>,
  ) {
    const result = await serializable(this.db, async (tx) => {
      const change = await callback(tx);
      if (!change.type) return change;
      for (const userId of [...new Set(userIds)].sort()) {
        const counter = await tx.chatEventCounter.upsert({
          where: { userId },
          create: { userId, sequence: 1n },
          update: { sequence: { increment: 1n } },
        });
        await tx.chatEvent.create({
          data: {
            userId,
            id: counter.sequence,
            conversationId: change.conversationId,
            type: change.type,
            messageId: change.messageId,
            ...(change.push?.userId === userId
              ? { pushMessageId: change.push.messageId, pushAfter: new Date() }
              : {}),
          },
        });
      }
      return change;
    });
    if (result.type) {
      await Promise.allSettled(
        userIds.map((userId) =>
          this.redis.client.publish(
            'chat:changes',
            JSON.stringify({ userId, type: 'change' }),
          ),
        ),
      );
    }
    return result;
  }

  async open(userId: string, rawPeerId: unknown) {
    const peerId = chatId(rawPeerId);
    const peer = await this.db.user.findFirst({
      where: { id: peerId, enabled: true, accountStatus: 'ACTIVE' },
      select: { id: true },
    });
    if (!peer) throw new ChatError('User not found', 404);
    if (!this.enabled(peer.id))
      throw new ChatError('Messaging is unavailable for this user', 403);
    const keys = pair(userId, peer.id);
    const conversation = await serializable(this.db, async (tx) => {
      const row = await tx.chatConversation.upsert({
        where: { userLowId_userHighId: keys },
        create: { ...keys, initiatedById: userId },
        update: {},
      });
      await tx.chatMember.createMany({
        data: [userId, peer.id].map((id) => ({
          userId: id,
          conversationId: row.id,
        })),
        skipDuplicates: true,
      });
      return row;
    });
    return this.summary(this.db, conversation, userId);
  }

  async settings(userId: string, privacy?: unknown) {
    if (privacy === undefined) {
      return (
        (await this.db.chatSetting.findUnique({ where: { userId } })) ?? {
          privacy: 'EVERYONE',
        }
      );
    }
    if (
      privacy !== 'EVERYONE' &&
      privacy !== 'MUTUAL_FOLLOWS' &&
      privacy !== 'NOBODY'
    )
      throw new ChatError('Invalid messaging preference');
    return this.db.chatSetting.upsert({
      where: { userId },
      create: { userId, privacy },
      update: { privacy },
    });
  }

  private async startingStatus(tx: Tx, userId: string, peerId: string) {
    const setting = await tx.chatSetting.findUnique({
      where: { userId: peerId },
    });
    if (setting?.privacy === 'NOBODY')
      throw new ChatError('This user does not accept new messages', 403);
    const follows = await tx.userFollow.count({
      where: {
        OR: [
          { authorId: userId, followerId: peerId },
          { authorId: peerId, followerId: userId },
        ],
      },
    });
    if (follows === 2) return 'ACCEPTED';
    if (setting?.privacy === 'MUTUAL_FOLLOWS')
      throw new ChatError('This user only accepts mutual follows', 403);
    return 'PENDING';
  }

  async send(userId: string, id: string, body: Body) {
    const clientMessageId = clientId(body.clientMessageId);
    const type = body.type;
    if (
      type !== 'TEXT' &&
      type !== 'REEL' &&
      type !== 'IMAGE' &&
      type !== 'VIDEO'
    )
      throw new ChatError('Invalid message type');
    const content =
      type === 'TEXT' && typeof body.content === 'string'
        ? body.content.trim()
        : null;
    if (type === 'TEXT' && (!content || [...content].length > 2000))
      throw new ChatError('Enter between 1 and 2000 characters');
    const videoId = type === 'REEL' ? chatId(body.videoId) : null;
    const attachmentId =
      type === 'IMAGE' || type === 'VIDEO' ? chatId(body.attachmentId) : null;
    const replyToId =
      body.replyToMessageId == null ? null : chatId(body.replyToMessageId);
    const payload = {
      type,
      content,
      videoId,
      attachmentId,
      replyToId,
    } as const;
    const payloadHash = createHash('sha256')
      .update(JSON.stringify(payload))
      .digest('hex');
    const conversation = await this.getConversation(this.db, userId, id);
    const peerId = this.peer(conversation, userId);
    await this.update([userId, peerId], async (tx) => {
      const row = await this.getConversation(tx, userId, id, true);
      const duplicate = await tx.chatMessage.findUnique({
        where: {
          senderId_clientMessageId: { senderId: userId, clientMessageId },
        },
      });
      if (duplicate) {
        if (
          duplicate.payloadHash !== payloadHash ||
          duplicate.conversationId !== id
        )
          throw new ChatError('Client message UUID has already been used', 409);
        return { conversationId: id };
      }
      await this.assertCanInteract(tx, row, userId, peerId);
      if (row.status === 'REJECTED' || row.status === 'PENDING')
        throw new ChatError('This conversation is waiting for permission', 403);
      const status =
        row.status === 'DRAFT'
          ? await this.startingStatus(tx, userId, peerId)
          : row.status;
      if (status === 'PENDING') {
        if (type !== 'TEXT' || replyToId)
          throw new ChatError('Send a text request first', 403);
        const recent = await tx.chatMessage.count({
          where: {
            senderId: userId,
            isRequest: true,
            createdAt: { gte: new Date(Date.now() - 86400000) },
          },
        });
        if (recent >= 10)
          throw new ChatError('Daily message request limit reached', 429);
      }
      if (replyToId) {
        const reply = await tx.chatMessage.findFirst({
          where: {
            id: replyToId,
            conversationId: id,
            revokedAt: null,
            ...visible(userId),
          },
        });
        if (!reply) throw new ChatError('Quoted message is unavailable', 404);
      }
      if (
        videoId &&
        !(await tx.video.findFirst({
          where: { id: videoId, status: 'APPROVED' },
        }))
      )
        throw new ChatError('Reel is unavailable', 404);
      if (attachmentId) {
        await tx.$queryRaw`SELECT id FROM chat_attachments WHERE id = ${attachmentId} FOR UPDATE`;
        const attachment = await tx.chatAttachment.findFirst({
          where: { id: attachmentId, ownerId: userId, conversationId: id },
        });
        if (
          !attachment ||
          attachment.createdAt.getTime() < Date.now() - 86400000 ||
          !attachment.contentType.startsWith(
            type === 'IMAGE' ? 'image/' : 'video/',
          ) ||
          (await tx.chatMessage.findFirst({
            where: { conversationId: id, attachmentId },
            select: { id: true },
          }))
        )
          throw new ChatError('Attachment is unavailable', 404);
      }
      const next = await tx.chatConversation.update({
        where: { id },
        data: {
          status,
          initiatedById: row.lastSequence === 0 ? userId : row.initiatedById,
          lastSequence: { increment: 1 },
        },
      });
      const created = await tx.chatMessage.create({
        data: {
          ...payload,
          payloadHash,
          isRequest: status === 'PENDING',
          conversationId: id,
          senderId: userId,
          clientMessageId,
          sequence: next.lastSequence,
        },
      });
      await enqueueNotification(tx, { recipientId: peerId, actorId: userId, kind: 'MESSAGE',
        dedupKey: 'message:' + created.id, conversationId: id });
      return {
        conversationId: id,
        type: 'message',
        messageId: created.id,
        push: { userId: peerId, messageId: created.id },
      };
    });
    const message = await this.db.chatMessage.findUniqueOrThrow({
      where: {
        senderId_clientMessageId: { senderId: userId, clientMessageId },
      },
    });
    return this.message(this.db, message, userId);
  }

  private async assertCanInteract(
    tx: Tx,
    row: ChatConversation,
    userId: string,
    peerId: string,
  ) {
    if (!this.enabled(peerId))
      throw new ChatError('Messaging is unavailable', 403);
    const active = await tx.user.count({
      where: {
        id: { in: [userId, peerId] },
        enabled: true,
        accountStatus: 'ACTIVE',
      },
    });
    if (
      active !== 2 ||
      (await this.blocked(tx, userId, this.peer(row, userId))).blocked
    )
      throw new ChatError('Messaging is unavailable', 403);
  }

  private async message(tx: Tx, row: ChatMessage, userId: string) {
    const { payloadHash: _, ...data } = row;
    const [hidden, quote, reel, reactions] = await Promise.all([
      tx.chatHiddenMessage.findUnique({
        where: { messageId_userId: { messageId: row.id, userId } },
      }),
      !row.revokedAt && row.replyToId
        ? tx.chatMessage.findFirst({
            where: { id: row.replyToId, revokedAt: null, ...visible(userId) },
            select: { id: true, type: true, content: true, senderId: true },
          })
        : null,
      !row.revokedAt && row.videoId
        ? tx.video.findFirst({
            where: { id: row.videoId, status: 'APPROVED' },
            select: { id: true, authorId: true, title: true, coverUrl: true },
          })
        : null,
      !row.revokedAt
        ? tx.chatReaction.findMany({
            where: { messageId: row.id },
            select: { userId: true, emoji: true },
          })
        : [],
    ]);
    if (hidden || row.revokedAt)
      return {
        ...data,
        content: null,
        videoId: null,
        attachmentId: null,
        replyToId: null,
        hidden: Boolean(hidden),
        quote: null,
        reel: null,
        reactions: [],
      };
    return {
      ...data,
      hidden: false,
      quote,
      reel: reel && {
        ...reel,
        coverUrl: reel.coverUrl ? '/videos/' + reel.id + '/cover' : null,
      },
      reactions,
    };
  }

  private async summary(tx: Tx, row: ChatConversation, userId: string) {
    const peerId = this.peer(row, userId);
    const [peer, me, other, last, block] = await Promise.all([
      tx.user.findUnique({
        where: { id: peerId },
        select: { id: true, username: true, displayName: true, nickname: true },
      }),
      tx.chatMember.findUniqueOrThrow({
        where: { conversationId_userId: { conversationId: row.id, userId } },
      }),
      tx.chatMember.findUnique({
        where: {
          conversationId_userId: { conversationId: row.id, userId: peerId },
        },
      }),
      tx.chatMessage.findFirst({
        where: { conversationId: row.id, ...visible(userId) },
        orderBy: { sequence: 'desc' },
      }),
      this.blocked(tx, userId, peerId),
    ]);
    const canSeePresence = row.status === 'ACCEPTED' && !block.blocked;
    const presence = canSeePresence
      ? await this.presence.read(peerId).catch(() => null)
      : null;
    const unreadCount = await tx.chatMessage.count({
      where: {
        conversationId: row.id,
        senderId: peerId,
        sequence: { gt: me.lastReadSeq },
        revokedAt: null,
        ...visible(userId),
      },
    });
    return {
      id: row.id,
      status: row.status,
      initiatedById: row.initiatedById,
      updatedAt: row.updatedAt,
      peer,
      muted: me.muted,
      unreadCount,
      ...block,
      peerReadSeq: canSeePresence ? (other?.lastReadSeq ?? 0) : null,
      online: presence?.online ?? false,
      lastSeen: presence?.lastSeen ?? null,
      presenceVersion: presence?.version ?? '0',
      lastMessage: last && (await this.message(tx, last, userId)),
    };
  }

  async detail(userId: string, id: string) {
    return this.summary(
      this.db,
      await this.getConversation(this.db, userId, id),
      userId,
    );
  }

  async badge(userId: string) {
    const [result] = await this.db.$queryRaw<{ unread: bigint }[]>`
      SELECT COUNT(*) AS unread
      FROM chat_members member
      JOIN chat_conversations conversation ON conversation.id = member.conversation_id
      JOIN chat_messages message ON message.conversation_id = conversation.id
      LEFT JOIN chat_hidden_messages hidden ON hidden.message_id = message.id AND hidden.user_id = member.user_id
      WHERE member.user_id = ${userId} AND hidden.message_id IS NULL AND message.revoked_at IS NULL
      AND message.sender_id <> member.user_id AND message.sequence > member.last_read_seq
      AND conversation.status IN ('ACCEPTED', 'PENDING')
    `;
    return { unread: Number(result.unread) };
  }

  async inbox(userId: string, box?: string, before?: string) {
    if (box && !['inbox', 'requests', 'sent'].includes(box))
      throw new ChatError('Invalid inbox');
    const filter: Prisma.ChatConversationWhereInput =
      box === 'requests'
        ? { status: 'PENDING', initiatedById: { not: userId } }
        : box === 'sent'
          ? { status: 'PENDING', initiatedById: userId }
          : { status: 'ACCEPTED' };
    const cursor = before
      ? Buffer.from(before, 'base64url').toString().split('|')
      : null;
    const date = cursor ? new Date(cursor[0]) : null;
    if (cursor && (!date || !Number.isFinite(date.getTime()) || !cursor[1]))
      throw new ChatError('Invalid inbox cursor');
    return this.db.$transaction(
      async (tx) => {
        const counter = await tx.chatEventCounter.findUnique({
          where: { userId },
        });
        const rows = await tx.chatConversation.findMany({
          where: {
            ...filter,
            lastSequence: { gt: 0 },
            AND: [
              { OR: [{ userLowId: userId }, { userHighId: userId }] },
              ...(date && cursor
                ? [
                    {
                      OR: [
                        { updatedAt: { lt: date } },
                        { updatedAt: date, id: { lt: chatId(cursor[1]) } },
                      ],
                    },
                  ]
                : []),
            ],
          },
          orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
          take: 31,
        });
        const tail = rows[29];
        return {
          items: await Promise.all(
            rows.slice(0, 30).map((row) => this.summary(tx, row, userId)),
          ),
          cursor: String(counter?.sequence ?? 0n),
          nextCursor:
            rows.length > 30
              ? Buffer.from(
                  tail.updatedAt.toISOString() + '|' + tail.id,
                ).toString('base64url')
              : null,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async history(userId: string, id: string, before?: string) {
    await this.getConversation(this.db, userId, id);
    const rows = await this.db.chatMessage.findMany({
      where: {
        conversationId: id,
        ...visible(userId),
        ...(before ? { sequence: { lt: sequence(before) } } : {}),
      },
      orderBy: { sequence: 'desc' },
      take: 31,
    });
    return {
      items: await Promise.all(
        rows.slice(0, 30).map((row) => this.message(this.db, row, userId)),
      ),
      nextCursor: rows.length > 30 ? String(rows[29].sequence) : null,
    };
  }

  async sync(
    userId: string,
    after: string = '0',
    delta = false,
    activeId?: string,
  ) {
    if (!/^\d{1,18}$/.test(after)) throw new ChatError('Invalid sync cursor');
    const from = BigInt(after);
    return this.db.$transaction(
      async (tx) => {
        const counter = await tx.chatEventCounter.findUnique({
          where: { userId },
        });
        const current = counter?.sequence ?? 0n;
        const events = await tx.chatEvent.findMany({
          where: {
            userId,
            id: { gt: from },
            createdAt: { gte: new Date(Date.now() - retention) },
          },
          orderBy: { id: 'asc' },
          take: delta ? 31 : 101,
        });
        const reset =
          from > current || (from < current && events[0]?.id !== from + 1n);
        const limit = delta ? 30 : 100;
        const items = reset ? [] : events.slice(0, limit);
        const payload =
          delta && items.length
            ? await this.syncDelta(tx, userId, items, activeId)
            : { conversations: [], messages: [], reloadHistory: false };
        return {
          reset,
          items: items.map(({ id, conversationId, type, createdAt }) => ({
            id: String(id),
            conversationId,
            type,
            createdAt,
          })),
          cursor: String(reset ? current : (items.at(-1)?.id ?? from)),
          hasMore: !reset && events.length > limit,
          ...(delta ? payload : {}),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  private async syncDelta(
    tx: Tx,
    userId: string,
    events: {
      conversationId: string;
      type: string;
      messageId: string | null;
    }[],
    activeId?: string,
  ) {
    const conversations = await tx.chatConversation.findMany({
      where: {
        id: { in: [...new Set(events.map((event) => event.conversationId))] },
        OR: [{ userLowId: userId }, { userHighId: userId }],
      },
    });
    const summaries = await Promise.all(
      conversations.map((row) => this.summary(tx, row, userId)),
    );
    const active = conversations.find((row) => row.id === activeId);
    const edits = new Map<string, boolean>();
    let reloadHistory = false;
    if (active) {
      for (const event of events) {
        if (
          event.conversationId !== active.id ||
          !['message', 'react', 'hide', 'revoke'].includes(event.type)
        )
          continue;
        if (!event.messageId) reloadHistory = true;
        else
          edits.set(
            event.messageId,
            event.type === 'message' || edits.get(event.messageId) === true,
          );
      }
    }
    const rows =
      edits.size && active
        ? await tx.chatMessage.findMany({
            where: { id: { in: [...edits.keys()] }, conversationId: active.id },
          })
        : [];
    const messages = await Promise.all(
      rows.map(async (row) => ({
        add: edits.get(row.id) === true,
        message: await this.message(tx, row, userId),
      })),
    );
    return { conversations: summaries, messages, reloadHistory };
  }

  async requestDecision(userId: string, id: string, accept: unknown) {
    if (typeof accept !== 'boolean')
      throw new ChatError('Invalid request decision');
    const peerId = this.peer(
      await this.getConversation(this.db, userId, id),
      userId,
    );
    await this.update([userId, peerId], async (tx) => {
      const row = await this.getConversation(tx, userId, id, true);
      if (row.initiatedById === userId || row.status === 'DRAFT')
        throw new ChatError('Only the recipient can decide on a request', 403);
      await this.assertCanInteract(tx, row, userId, peerId);
      const status = accept ? 'ACCEPTED' : 'REJECTED';
      if (row.status === status) return { conversationId: id };
      if (row.status === 'ACCEPTED')
        throw new ChatError('This request has already been accepted', 409);
      await tx.chatConversation.update({ where: { id }, data: { status } });
      return { conversationId: id, type: 'request' };
    });
    return this.detail(userId, id);
  }

  async memberUpdate(
    userId: string,
    id: string,
    field: 'read' | 'mute',
    value: unknown,
  ) {
    const peerId = this.peer(
      await this.getConversation(this.db, userId, id),
      userId,
    );
    const readers = field === 'read' ? [userId, peerId] : [userId];
    await this.update(readers, async (tx) => {
      const row = await this.getConversation(tx, userId, id, true);
      if (field === 'mute' && typeof value !== 'boolean')
        throw new ChatError('Invalid mute value');
      if (field === 'read') {
        if (row.status !== 'ACCEPTED') return { conversationId: id };
        await this.assertCanInteract(tx, row, userId, peerId);
      }
      const where = { conversationId: id, userId };
      const target =
        field === 'read' ? Math.min(sequence(value), row.lastSequence) : null;
      const change = await tx.chatMember.updateMany({
        where:
          target === null ? where : { ...where, lastReadSeq: { lt: target } },
        data:
          target === null ? { muted: value === true } : { lastReadSeq: target },
      });
      return { conversationId: id, type: change.count ? field : undefined };
    });
    return this.detail(userId, id);
  }

  async changeMessage(
    userId: string,
    id: string,
    messageId: string,
    action: 'hide' | 'revoke' | 'react',
    emoji?: unknown,
  ) {
    const peerId = this.peer(
      await this.getConversation(this.db, userId, id),
      userId,
    );
    await this.update(
      action === 'hide' ? [userId] : [userId, peerId],
      async (tx) => {
        const row = await this.getConversation(tx, userId, id, true);
        const message = await tx.chatMessage.findFirst({
          where: { id: messageId, conversationId: id },
        });
        if (!message) throw new ChatError('Message not found', 404);
        const key = { messageId, userId };
        if (action === 'hide') {
          await tx.chatHiddenMessage.upsert({
            where: { messageId_userId: key },
            create: key,
            update: {},
          });
        } else if (action === 'revoke') {
          if (message.senderId !== userId)
            throw new ChatError('Only the sender can recall this message', 403);
          if (message.revokedAt) return { conversationId: id };
          await tx.chatMessage.update({
            where: { id: messageId },
            data: {
              revokedAt: new Date(),
              content: null,
              videoId: null,
              replyToId: null,
            },
          });
          await tx.chatReaction.deleteMany({ where: { messageId } });
        } else {
          await this.assertCanInteract(tx, row, userId, peerId);
          if (
            row.status !== 'ACCEPTED' ||
            message.revokedAt ||
            (await tx.chatHiddenMessage.findUnique({
              where: { messageId_userId: key },
            }))
          )
            throw new ChatError('Reaction is unavailable', 403);
          if (emoji === null) await tx.chatReaction.deleteMany({ where: key });
          else {
            if (
              typeof emoji !== 'string' ||
              [...emoji].length > 16 ||
              !/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u.test(
                emoji,
              )
            )
              throw new ChatError('Choose an emoji');
            await tx.chatReaction.upsert({
              where: { messageId_userId: key },
              create: { ...key, emoji },
              update: { emoji },
            });
          }
        }
        return { conversationId: id, type: action, messageId: message.id };
      },
    );
    return { success: true };
  }

  async setBlock(userId: string, peerId: string, blocked: boolean) {
    const { id } = await this.open(userId, peerId);
    const canonicalPeer = this.peer(
      await this.getConversation(this.db, userId, id),
      userId,
    );
    await this.update([userId, canonicalPeer], async (tx) => {
      const row = await this.getConversation(tx, userId, id, true);
      const key = { blockerId: userId, blockedId: canonicalPeer };
      if (blocked) {
        await tx.chatBlock.upsert({
          where: { blockerId_blockedId: key },
          create: key,
          update: {},
        });
        if (row.status === 'PENDING')
          await tx.chatConversation.update({
            where: { id },
            data: { status: 'REJECTED' },
          });
      } else await tx.chatBlock.deleteMany({ where: key });
      return { conversationId: id, type: 'block' };
    });
    return this.detail(userId, id);
  }
}
