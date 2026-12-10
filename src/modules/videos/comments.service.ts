import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import {
  activeActor,
  serializable,
} from '../../infrastructure/database/transaction.js';
import type { AuthPrincipal } from '../auth/auth-principal.js';
import { AuthError } from '../auth/auth-error.js';
import { pagination } from './pagination.js';
import type { CommentDto } from './comments.dto.js';
import { StorageService } from '../../infrastructure/storage/storage.service.js';
import { createHash } from 'node:crypto';
import { enqueueNotification } from '../notifications/notifications.service.js';
import { ChatError } from '../chat/chat.service.js';
import { CommentUpdatesSocket } from './comment-updates.socket.js';

type Tx = Prisma.TransactionClient;
type Mention = { id: string; username: string };
@Injectable()
export class CommentsService {
  constructor(
    private readonly db: PrismaService,
    private readonly storage: StorageService,
    private readonly updates: CommentUpdatesSocket,
  ) {}
  private async approved(id: string) {
    const v = await this.db.video.findUnique({ where: { id } });
    if (!v) throw new AuthError(2001, 'Video not existed', 404);
    if (v.status !== 'APPROVED')
      throw new AuthError(2006, 'Video is not approved', 400);
  }
  private async map(
    c: Prisma.VideoCommentGetPayload<{ include: { author: true } }>,
    viewerId?: string,
  ) {
    const deleted = c.status === 'DELETED';
    const [replyCount, likeCount, liked, replyTo] = viewerId
      ? await Promise.all([
          c.parentCommentId
            ? 0
            : this.db.videoComment.count({
                where: { parentCommentId: c.id, status: 'VISIBLE' },
              }),
          deleted
            ? 0
            : this.db.commentLike.count({ where: { commentId: c.id } }),
          deleted
            ? null
            : this.db.commentLike.findUnique({
                where: {
                  commentId_userId: { commentId: c.id, userId: viewerId },
                },
              }),
          c.replyToCommentId
            ? this.db.videoComment.findUnique({
                where: { id: c.replyToCommentId },
                select: { author: { select: { username: true } } },
              })
            : null,
        ])
      : [0, 0, null, null];
    return {
      id: c.id,
      videoId: c.videoId,
      authorId: deleted ? null : c.authorId,
      authorNickname: deleted ? null : c.author.nickname,
      authorAvatar: deleted
        ? null
        : await this.storage.signedAvatarUrl(c.author.avatarUrl),
      username: deleted ? null : c.author.username,
      content: deleted ? '' : c.content,
      mentions: deleted ? [] : (c.mentions ?? []),
      parentCommentId: c.parentCommentId,
      replyToCommentId: c.replyToCommentId,
      replyToUsername: replyTo?.author.username ?? null,
      clientMutationId: viewerId === c.authorId ? c.clientMutationId : null,
      deleted,
      replyCount,
      likeCount,
      liked: Boolean(liked),
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    };
  }
  async list(videoId: string, page?: string, size?: string) {
    const p = pagination(page, size);
    await this.approved(videoId);
    const where = {
      videoId,
      status: 'VISIBLE' as const,
      parentCommentId: null,
    };
    const [items, totalElements] = await this.db.$transaction([
      this.db.videoComment.findMany({
        where,
        include: { author: true },
        orderBy: { createdAt: 'desc' },
        skip: p.page * p.size,
        take: p.size,
      }),
      this.db.videoComment.count({ where }),
    ]);
    const totalPages = Math.ceil(totalElements / p.size);
    return {
      code: 1000,
      result: {
        content: await Promise.all(items.map((x) => this.map(x))),
        ...p,
        totalElements,
        totalPages,
        last: p.page >= totalPages - 1,
      },
    };
  }
  async cursor(
    videoId: string,
    cursor?: string,
    size?: string,
    viewerId?: string,
    parentId?: string,
  ) {
    const limit = pagination(undefined, size).size;
    await this.approved(videoId);
    let parts: string[] | undefined;
    if (cursor?.trim()) {
      if (!/^[A-Za-z0-9_-]+$/.test(cursor))
        throw new AuthError(2016, 'Invalid cursor', 400);
      parts = Buffer.from(cursor, 'base64url').toString().split('|');
      if (
        parts.length !== 2 ||
        !parts[1] ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(parts[0]) ||
        Number.isNaN(Date.parse(parts[0]))
      )
        throw new AuthError(2016, 'Invalid cursor', 400);
    }
    const timestamp = parts?.[0].replace('T', ' ').replace('Z', '');
    const condition = parts
      ? Prisma.sql`AND (c.created_at < CAST(${timestamp} AS DATETIME(6)) OR (c.created_at = CAST(${timestamp} AS DATETIME(6)) AND c.id < ${parts[1]}))`
      : Prisma.empty;
    const visible = parentId
      ? Prisma.sql`c.parent_comment_id = ${parentId} AND c.status = 'VISIBLE'`
      : viewerId
        ? Prisma.sql`c.parent_comment_id IS NULL AND (c.status = 'VISIBLE' OR EXISTS (SELECT 1 FROM video_comments r WHERE r.parent_comment_id=c.id AND r.status='VISIBLE'))`
        : Prisma.sql`c.parent_comment_id IS NULL AND c.status = 'VISIBLE'`;
    const rows = await this.db.$queryRaw<
      { id: string; stamp: string }[]
    >`SELECT c.id, DATE_FORMAT(c.created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS stamp FROM video_comments c WHERE c.video_id = ${videoId} AND ${visible} ${condition} ORDER BY c.created_at DESC, c.id DESC LIMIT ${limit + 1}`;
    const ids = rows.slice(0, limit);
    const comments = await this.db.videoComment.findMany({
      where: {
        id: { in: ids.map((x) => x.id) },
        ...((!viewerId || parentId) && { status: 'VISIBLE' }),
      },
      include: { author: true },
    });
    const map = new Map(comments.map((c) => [c.id, c]));
    const last = ids.at(-1);
    const hasNext = rows.length > limit;
    return {
      code: 1000,
      result: {
        data: await Promise.all(
          ids.flatMap((x) => {
            const c = map.get(x.id);
            return c ? [this.map(c, viewerId)] : [];
          }),
        ),
        hasNext,
        nextCursor:
          hasNext && last
            ? Buffer.from(last.stamp + '|' + last.id).toString('base64url')
            : null,
      },
    };
  }
  private async mentions(tx: Tx, body: CommentDto): Promise<Mention[]> {
    const ids = body.mentionedUserIds ?? [];
    if (!ids.length) return [];
    const users = await tx.user.findMany({
      where: { id: { in: ids }, enabled: true, accountStatus: 'ACTIVE' },
      select: { id: true, username: true },
    });
    const tokens = new Set(
      [
        ...body.content.matchAll(
          /(?:^|[^\p{L}\p{N}_.@-])@([\p{L}\p{N}_.-]+)/gu,
        ),
      ].map((token) => token[1].toLowerCase()),
    );
    if (
      users.length !== ids.length ||
      users.some((user) => !tokens.has(user.username.toLowerCase()))
    )
      throw new ChatError('Invalid mentions');
    return users;
  }
  private async notifyComment(
    tx: Tx,
    comment: { id: string; videoId: string; authorId: string },
    mentions: Mention[],
    owner?: string,
    replyAuthor?: string,
  ) {
    const recipients = new Map<string, 'COMMENT' | 'REPLY' | 'MENTION'>();
    if (owner) recipients.set(owner, 'COMMENT');
    for (const user of mentions) recipients.set(user.id, 'MENTION');
    if (replyAuthor) recipients.set(replyAuthor, 'REPLY');
    for (const [recipientId, kind] of [...recipients].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      await enqueueNotification(tx, {
        recipientId,
        kind,
        actorId: comment.authorId,
        dedupKey: 'comment:' + comment.id,
        commentId: comment.id,
        videoId: comment.videoId,
      });
    }
  }
  async thread(videoId: string, commentId: string, viewerId: string) {
    await this.approved(videoId);
    const target = await this.db.videoComment.findFirst({
      where: { videoId, id: commentId },
      include: { author: true },
    });
    if (!target || (target.parentCommentId && target.status !== 'VISIBLE'))
      throw new ChatError('Comment not found', 404);
    const root = target.parentCommentId
      ? await this.db.videoComment.findFirst({
          where: { id: target.parentCommentId, videoId },
          include: { author: true },
        })
      : target;
    if (!root) throw new ChatError('Comment not found', 404);
    const mapped = await this.map(root, viewerId);
    if (mapped.deleted && !mapped.replyCount)
      throw new ChatError('Comment not found', 404);
    return {
      root: mapped,
      target: target === root ? mapped : await this.map(target, viewerId),
    };
  }

  async search(viewerId: string, prefix: string) {
    const query = prefix?.trim() ?? '';
    if (!/^[\p{L}\p{N}_.-]{1,50}$/u.test(query)) return [];
    const blocks = await this.db.chatBlock.findMany({
      where: { OR: [{ blockerId: viewerId }, { blockedId: viewerId }] },
    });
    return this.db.user.findMany({
      where: {
        username: { startsWith: query },
        enabled: true,
        accountStatus: 'ACTIVE',
        id: {
          notIn: blocks.map((row) =>
            row.blockerId === viewerId ? row.blockedId : row.blockerId,
          ),
        },
      },
      select: { id: true, username: true, nickname: true },
      take: 8,
      orderBy: { username: 'asc' },
    });
  }
  async create(principal: AuthPrincipal, videoId: string, body: CommentDto) {
    const result = await serializable(this.db, async (tx) => {
      const user = await activeActor(tx, principal.userId, principal.sub);
      const video = await tx.video.findUnique({ where: { id: videoId } });
      if (!video) throw new AuthError(2001, 'Video not existed', 404);
      if (video.status !== 'APPROVED')
        throw new AuthError(2006, 'Video is not approved', 400);
      const now = new Date();
      const hash = body.clientMutationId
        ? createHash('sha256')
            .update(
              JSON.stringify([
                videoId,
                body.content.trim(),
                body.parentCommentId ?? null,
                body.replyToCommentId ?? null,
                [...(body.mentionedUserIds ?? [])].sort(),
              ]),
            )
            .digest('hex')
        : null;
      if (body.clientMutationId) {
        const existing = await tx.videoComment.findUnique({
          where: {
            authorId_clientMutationId: {
              authorId: user.id,
              clientMutationId: body.clientMutationId,
            },
          },
          include: { author: true },
        });
        if (existing) {
          if (existing.mutationHash !== hash)
            throw new ChatError('Mutation ID already used', 409);
          return { comment: existing, created: false };
        }
      }
      let replyAuthor: string | undefined;
      if (body.parentCommentId || body.replyToCommentId) {
        if (!body.parentCommentId || !body.replyToCommentId)
          throw new ChatError('Reply target required');
        const [root, target] = await Promise.all([
          tx.videoComment.findFirst({
            where: { id: body.parentCommentId, videoId, parentCommentId: null },
          }),
          tx.videoComment.findFirst({
            where: { id: body.replyToCommentId, videoId, status: 'VISIBLE' },
          }),
        ]);
        if (
          !root ||
          !target ||
          (target.parentCommentId ?? target.id) !== root.id
        )
          throw new ChatError('Reply target unavailable', 404);
        replyAuthor = target.authorId;
      }
      const mentions = await this.mentions(tx, body);
      const comment = await tx.videoComment.create({
        data: {
          videoId,
          authorId: user.id,
          content: body.content.trim(),
          status: 'VISIBLE',
          createdAt: now,
          updatedAt: now,
          parentCommentId: body.parentCommentId,
          replyToCommentId: body.replyToCommentId,
          clientMutationId: body.clientMutationId,
          mutationHash: hash,
          ...(mentions.length && { mentions }),
        },
        include: { author: true },
      });
      await tx.video.update({
        where: { id: videoId },
        data: { commentCount: { increment: 1 } },
      });
      await this.notifyComment(
        tx,
        comment,
        mentions,
        video.authorId,
        replyAuthor,
      );
      return { comment, created: true };
    });
    if (result.created) this.updates.publish(videoId);
    return { code: 1000, result: await this.map(result.comment, principal.userId) };
  }
  async edit(
    principal: AuthPrincipal,
    videoId: string,
    id: string,
    body: CommentDto,
  ) {
    await this.approved(videoId);
    const result = await serializable(this.db, async (tx) => {
      const user = await activeActor(tx, principal.userId, principal.sub);
      const previous = await tx.videoComment.findFirst({
        where: { id, videoId, authorId: user.id, status: 'VISIBLE' },
      });
      if (!previous) throw new ChatError('Comment not found', 404);
      const mentions = await this.mentions(tx, body);
      const seen = new Set(
        (Array.isArray(previous.mentions)
          ? (previous.mentions as Mention[])
          : []
        ).map((entry) => entry.id),
      );
      const updated = await tx.videoComment.update({
        where: { id },
        data: { content: body.content.trim(), mentions, updatedAt: new Date() },
        include: { author: true },
      });
      await this.notifyComment(
        tx,
        updated,
        mentions.filter((entry) => !seen.has(entry.id)),
      );
      return updated;
    });
    return this.map(result, principal.userId);
  }
  async like(
    principal: AuthPrincipal,
    videoId: string,
    id: string,
    liked: boolean,
  ) {
    await this.approved(videoId);
    return serializable(this.db, async (tx) => {
      const user = await activeActor(tx, principal.userId, principal.sub);
      const comment = await tx.videoComment.findFirst({
        where: { id, videoId, status: 'VISIBLE' },
      });
      if (!comment) throw new ChatError('Comment not found', 404);
      const key = { userId: user.id, commentId: id };
      if (liked) {
        await tx.commentLike.createMany({ data: [key], skipDuplicates: true });
        await enqueueNotification(tx, {
          recipientId: comment.authorId,
          actorId: user.id,
          kind: comment.parentCommentId ? 'REPLY_LIKE' : 'COMMENT_LIKE',
          dedupKey: 'comment-like:' + user.id + ':' + id,
          commentId: id,
          videoId,
        });
      } else await tx.commentLike.deleteMany({ where: key });
      return {
        liked,
        likeCount: await tx.commentLike.count({ where: { commentId: id } }),
      };
    });
  }
  async remove(principal: AuthPrincipal, videoId: string, commentId: string) {
    const changed = await serializable(this.db, async (tx) => {
      const user = await activeActor(tx, principal.userId, principal.sub);
      const comment = await tx.videoComment.findUnique({
        where: { id: commentId },
        include: { video: { select: { status: true } } },
      });
      if (!comment || comment.videoId !== videoId)
        throw new AuthError(2101, 'Comment not existed', 404);
      if (
        comment.authorId !== user.id &&
        !principal.scope
          ?.split(' ')
          .some((x) => ['ROLE_ADMIN', 'ROLE_REVIEWER'].includes(x))
      )
        throw new AuthError(2103, 'You cannot access this comment', 403);
      const result = await tx.videoComment.updateMany({
        where: { id: commentId, status: 'VISIBLE' },
        data: {
          status: 'DELETED',
          deletedAt: new Date(),
          updatedAt: new Date(),
        },
      });
      if (result.count)
        await tx.video.updateMany({
          where: { id: videoId, commentCount: { gt: 0 } },
          data: { commentCount: { decrement: 1 } },
        });
      return Boolean(result.count) && comment.video.status === 'APPROVED';
    });
    if (changed) this.updates.publish(videoId);
    return { code: 1000 };
  }
}
