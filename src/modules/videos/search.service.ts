import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { StorageService } from '../../infrastructure/storage/storage.service.js';

export const searchTypes = ['reels', 'hashtags', 'users', 'sounds'] as const;
export type SearchType = (typeof searchTypes)[number];

type SearchOptions = {
  query: string;
  type: SearchType | 'all';
  hashtag?: string;
  soundId?: string;
  cursor?: string;
  size: number;
  viewerId?: string;
};
type ReelFilters = Pick<SearchOptions, 'hashtag' | 'soundId'>;
type Key = { id: string; match_rank: number | bigint };
type ReelRow = Key & {
  title: string;
  authorId: string;
  hasCover: number | bigint;
  authorUsername: string;
  authorAvatar: string | null;
  views: bigint;
  likeCount: bigint;
  liked: number | bigint;
};
type HashtagRow = Key & { reelCount: bigint };
type UserRow = Key & {
  username: string;
  nickname: string;
  avatarUrl: string | null;
};
type SoundRow = Key & { title: string; durationSeconds: number };

const activeAuthor = Prisma.sql`u.enabled = TRUE AND u.account_status = 'ACTIVE'`;
const visibleReel = Prisma.sql`v.status = 'APPROVED' AND ${activeAuthor}`;

function fold(value: string) {
  return value.normalize('NFC').replace(/[đĐ]/g, 'd');
}

function searchable(field: Prisma.Sql) {
  // Use a binary comparison for the replacement and a Vietnamese-friendly
  // accent-insensitive comparison for ranking and matching the result.
  return Prisma.sql`REPLACE(REPLACE(${field} COLLATE utf8mb4_bin, 'đ', 'd'), 'Đ', 'd') COLLATE utf8mb4_0900_ai_ci`;
}

function match(field: Prisma.Sql, query: string) {
  const column = searchable(field);
  const literal = query.replace(/[!%_]/g, '!$&');
  const prefix = `${literal}%`;
  return {
    rank: query
      ? Prisma.sql`CASE WHEN ${column} = ${query} THEN 0 WHEN ${column} LIKE ${prefix} ESCAPE '!' THEN 1 ELSE 2 END`
      : Prisma.sql`0`,
    where: query
      ? Prisma.sql`${column} LIKE ${`%${literal}%`} ESCAPE '!'`
      : Prisma.sql`TRUE`,
  };
}

function decodeCursor(value: string | undefined, scope: string) {
  if (!value) return null;
  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(value, 'base64url').toString('utf8'),
    );
    if (
      Array.isArray(decoded) &&
      decoded.length === 3 &&
      decoded[0] === scope &&
      Number.isInteger(decoded[1]) &&
      decoded[1] >= 0 &&
      decoded[1] <= 2 &&
      typeof decoded[2] === 'string' &&
      decoded[2].length > 0 &&
      decoded[2].length <= 60
    )
      return { rank: Number(decoded[1]), id: String(decoded[2]) };
  } catch {
    // Malformed tokens use the same response as tokens from another search.
  }
  throw new BadRequestException('Invalid search cursor');
}

@Injectable()
export class SearchService {
  constructor(
    private readonly db: PrismaService,
    private readonly storage: StorageService,
  ) {}

  async avatar(id: string) {
    const user = await this.db.user.findFirst({
      where: { id, enabled: true, accountStatus: 'ACTIVE' },
      select: { avatarUrl: true },
    });
    if (!user?.avatarUrl || !this.storage.isManagedAvatar(user.avatarUrl))
      throw new NotFoundException('Image not found');
    return this.storage.openImage(user.avatarUrl, 'avatars');
  }

  private avatarUrl(id: string, value: string | null) {
    if (!value) return null;
    if (this.storage.isManagedAvatar(value))
      return `/search/avatars/${encodeURIComponent(id)}`;
    try {
      const url = new URL(value);
      if (
        (url.protocol === 'https:' || url.protocol === 'http:') &&
        !url.username &&
        !url.password
      )
        return value;
    } catch {
      // Missing or invalid avatar URLs are rendered as initials.
    }
    return null;
  }

  async find(options: SearchOptions) {
    const query = fold(options.query.trim().replace(/^[@#]/, '').trim());
    const { type, hashtag, soundId, cursor, viewerId } = options;
    if (
      (hashtag && soundId) ||
      ((hashtag || soundId) && type !== 'reels') ||
      (type === 'all' && cursor)
    ) {
      throw new BadRequestException('Invalid search filter');
    }
    if (!query && !hashtag && !soundId)
      throw new BadRequestException('Enter a search term');

    if (type === 'all') {
      const [reels, hashtags, users, sounds] = await Promise.all([
        this.page('reels', query, 4, undefined, { viewerId }),
        this.page('hashtags', query, 4),
        this.page('users', query, 4),
        this.page('sounds', query, 4),
      ]);
      return { groups: { reels, hashtags, users, sounds } };
    }
    return this.page(type, query, options.size, cursor, {
      hashtag,
      soundId,
      viewerId,
    });
  }

  private async page(
    type: SearchType,
    query: string,
    size: number,
    cursor?: string,
    filters: ReelFilters & { viewerId?: string } = {},
  ) {
    const scope = createHash('sha256')
      .update(JSON.stringify([type, query, filters.hashtag, filters.soundId]))
      .digest('base64url');
    const after = decodeCursor(cursor, scope);
    const paginate = Prisma.sql`
      ${
        after
          ? Prisma.sql`WHERE (result.match_rank > ${after.rank} OR (result.match_rank = ${after.rank} AND result.id > ${after.id}))`
          : Prisma.empty
      }
      ORDER BY result.match_rank, result.id
      LIMIT ${size + 1}`;

    const page = <T extends Key>(rows: T[]) => {
      const data = rows.slice(0, size);
      const hasNext = rows.length > size;
      const last = data.at(-1);
      return {
        data,
        hasNext,
        nextCursor:
          hasNext && last
            ? Buffer.from(
                JSON.stringify([scope, Number(last.match_rank), last.id]),
              ).toString('base64url')
            : null,
      };
    };

    switch (type) {
      case 'reels': {
        const title = match(Prisma.sql`v.title`, query);
        const tagFilter = filters.hashtag
          ? Prisma.sql`
          AND EXISTS (
            SELECT 1 FROM video_hashtags h WHERE h.video_id = v.id
            AND ${searchable(Prisma.sql`h.name`)} = ${fold(filters.hashtag)}
          )`
          : Prisma.empty;
        const soundFilter = filters.soundId
          ? Prisma.sql`
          AND v.sound_id = ${filters.soundId}
          AND EXISTS (SELECT 1 FROM sounds s WHERE s.id = v.sound_id AND s.enabled = TRUE)
        `
          : Prisma.empty;
        const liked = filters.viewerId
          ? Prisma.sql`EXISTS (
            SELECT 1 FROM video_likes l WHERE l.video_id = v.id AND l.user_id = ${filters.viewerId}
          )`
          : Prisma.sql`FALSE`;
        const rows = await this.db.$queryRaw<ReelRow[]>`
          SELECT * FROM (
            SELECT v.id, v.title, v.author_id AS authorId, (v.cover_url IS NOT NULL) AS hasCover,
              u.username AS authorUsername, u.avatar_url AS authorAvatar,
              v.view_count AS views, v.like_count AS likeCount, ${liked} AS liked,
              ${title.rank} AS match_rank
            FROM videos v JOIN users u ON u.id = v.author_id
            WHERE ${visibleReel} AND ${title.where} ${tagFilter} ${soundFilter}
          ) result ${paginate}`;
        const result = page(rows);
        return {
          ...result,
          data: result.data.map((reel) => {
            const {
              id,
              title,
              authorId,
              authorUsername,
              authorAvatar,
              hasCover,
              views,
              likeCount,
              liked,
            } = reel;
            return {
              type,
              id,
              title,
              authorId,
              authorUsername,
              authorAvatar: this.avatarUrl(authorId, authorAvatar),
              views: Number(views),
              likeCount: Number(likeCount),
              liked: Boolean(liked),
              coverUrl: hasCover
                ? `/videos/${encodeURIComponent(id)}/cover`
                : null,
            };
          }),
        };
      }
      case 'hashtags': {
        const name = match(Prisma.sql`tags.id`, query);
        const rows = await this.db.$queryRaw<HashtagRow[]>`
          SELECT * FROM (
            SELECT tags.id, tags.reelCount, ${name.rank} AS match_rank FROM (
              SELECT MIN(h.name COLLATE utf8mb4_bin) COLLATE utf8mb4_0900_ai_ci AS id,
                COUNT(DISTINCT h.video_id) AS reelCount
              FROM video_hashtags h JOIN videos v ON v.id = h.video_id
              JOIN users u ON u.id = v.author_id
              WHERE ${visibleReel} AND ${match(Prisma.sql`h.name`, query).where}
              GROUP BY ${searchable(Prisma.sql`h.name`)}
            ) tags
          ) result ${paginate}`;
        const result = page(rows);
        return {
          ...result,
          data: result.data.map(({ id, reelCount }) => ({
            type,
            id,
            name: id,
            reelCount: Number(reelCount),
          })),
        };
      }
      case 'users': {
        const username = match(Prisma.sql`u.username`, query);
        const rows = await this.db.$queryRaw<UserRow[]>`
          SELECT * FROM (
            SELECT u.id, u.username, u.nickname, u.avatar_url AS avatarUrl,
              ${username.rank} AS match_rank
            FROM users u WHERE ${activeAuthor} AND ${username.where}
          ) result ${paginate}`;
        const result = page(rows);
        return {
          ...result,
          data: result.data.map(({ id, username, nickname, avatarUrl }) => ({
            type,
            id,
            username,
            nickname,
            avatarUrl: this.avatarUrl(id, avatarUrl),
          })),
        };
      }
      case 'sounds': {
        const title = match(Prisma.sql`s.title`, query);
        const rows = await this.db.$queryRaw<SoundRow[]>`
          SELECT * FROM (
            SELECT s.id, s.title, s.duration_seconds AS durationSeconds, ${title.rank} AS match_rank
            FROM sounds s WHERE s.enabled = TRUE AND ${title.where}
          ) result ${paginate}`;
        const result = page(rows);
        return {
          ...result,
          data: result.data.map(({ id, title, durationSeconds }) => ({
            type,
            id,
            title,
            durationSeconds,
          })),
        };
      }
    }
  }
}
