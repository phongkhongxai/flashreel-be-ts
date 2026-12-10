import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { RedisService } from '../../infrastructure/redis/redis.service.js';
import { StorageService } from '../../infrastructure/storage/storage.service.js';
import { TokenService } from '../auth/token.service.js';
import { parseByteRange } from '../videos/video-media.service.js';
import { ChatError, ChatService } from './chat.service.js';

const run = promisify(execFile);
const MiB = 1024 * 1024;

function imageType(buffer: Buffer) {
  if (buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255])))
    return 'image/jpeg';
  if (
    buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return 'image/png';
  if (
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  )
    return 'image/webp';
  return null;
}

@Injectable()
export class ChatMedia {
  constructor(
    private readonly chat: ChatService,
    private readonly db: PrismaService,
    private readonly redis: RedisService,
    private readonly storage: StorageService,
    private readonly tokens: TokenService,
    private readonly config: ConfigService,
  ) {}

  private async normalize(buffer: Buffer) {
    if (buffer.toString('ascii', 4, 8) !== 'ftyp')
      throw new ChatError('Upload a JPEG, PNG, WebP, MP4 or MOV file', 415);
    const directory = await mkdtemp(join(tmpdir(), 'flashreel-chat-'));
    try {
      const input = join(directory, 'input.mov');
      const output = join(directory, 'output.mp4');
      await writeFile(input, buffer);
      const probe = await run(
        this.config.get<string>('FFPROBE_PATH') || 'ffprobe',
        [
          '-v',
          'error',
          '-protocol_whitelist',
          'file',
          '-show_entries',
          'format=duration:stream=codec_type',
          '-of',
          'json',
          input,
        ],
        { timeout: 15000 },
      );
      const info = JSON.parse(probe.stdout) as {
        format?: { duration?: string };
        streams?: { codec_type: string }[];
      };
      const duration = Number(info.format?.duration);
      if (
        !Number.isFinite(duration) ||
        duration <= 0 ||
        duration > 60 ||
        !info.streams?.some((stream) => stream.codec_type === 'video')
      )
        throw new ChatError('Video must be at most 60 seconds');
      await run(
        this.config.get<string>('FFMPEG_PATH') || 'ffmpeg',
        [
          '-nostdin',
          '-v',
          'error',
          '-protocol_whitelist',
          'file',
          '-i',
          input,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-map_metadata',
          '-1',
          '-vf',
          'scale=min(1280\\,iw):min(1280\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-preset',
          'fast',
          '-c:a',
          'aac',
          '-movflags',
          '+faststart',
          '-fs',
          String(50 * MiB),
          output,
        ],
        { timeout: 90000 },
      );
      const normalized = await readFile(output);
      if (normalized.length >= 50 * MiB)
        throw new ChatError('Processed video exceeds 50 MiB');
      return normalized;
    } catch (error) {
      if (error instanceof ChatError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new ChatError('Video processing is unavailable', 503);
      throw new ChatError('Video could not be processed', 422);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async upload(
    userId: string,
    conversationId: string,
    id: string,
    file?: Express.Multer.File,
  ) {
    const row = await this.chat.getConversation(
      this.db,
      userId,
      conversationId,
    );
    const peerId = this.chat.peer(row, userId);
    if (
      row.status !== 'ACCEPTED' ||
      (await this.chat.blocked(this.db, userId, peerId)).blocked
    )
      throw new ChatError('Attachments require an accepted conversation', 403);
    if (!file?.buffer.length || file.size > 50 * MiB)
      throw new ChatError('Invalid attachment size', 413);
    const existing = await this.db.chatAttachment.findUnique({ where: { id } });
    if (existing) {
      if (
        existing.ownerId !== userId ||
        existing.conversationId !== conversationId
      )
        throw new ChatError('Attachment ID is already in use', 409);
      return { id, contentType: existing.contentType };
    }
    const format = imageType(file.buffer);
    if (format && file.size > 10 * MiB)
      throw new ChatError('Image exceeds 10 MiB', 413);
    const buffer = format ? file.buffer : await this.normalize(file.buffer);
    const contentType = format ?? 'video/mp4';
    const key = 'chat/' + userId + '/' + randomUUID();
    await this.storage.client.putObject(
      this.storage.bucket,
      key,
      buffer,
      buffer.length,
      { 'Content-Type': contentType },
    );
    try {
      const stored = await this.db.chatAttachment.upsert({
        where: { id },
        update: {},
        create: {
          id,
          ownerId: userId,
          conversationId,
          contentType,
          storageKey: key,
          size: buffer.length,
        },
      });
      if (stored.storageKey !== key)
        await this.storage.client.removeObject(this.storage.bucket, key);
      if (stored.ownerId !== userId || stored.conversationId !== conversationId)
        throw new ChatError('Attachment ID is already in use', 409);
      return { id, contentType: stored.contentType };
    } catch (error) {
      await this.storage.client
        .removeObject(this.storage.bucket, key)
        .catch(() => {});
      throw error;
    }
  }

  private async readable(userId: string, id: string) {
    const attachment = await this.db.chatAttachment.findUnique({
      where: { id },
    });
    if (!attachment) throw new ChatError('Attachment unavailable', 404);
    await this.chat.getConversation(this.db, userId, attachment.conversationId);
    const message = await this.db.chatMessage.findFirst({
      where: {
        attachmentId: id,
        conversationId: attachment.conversationId,
        revokedAt: null,
        hiddenFor: { none: { userId } },
      },
      select: { id: true },
    });
    if (!message) throw new ChatError('Attachment unavailable', 404);
    return attachment;
  }

  async ticket(userId: string, id: string, accessToken: string) {
    await this.readable(userId, id);
    const { jti, exp, sub } = await this.tokens.verify(accessToken, 'access');
    const ticket = randomUUID();
    await this.redis.client.set(
      'chat:media:' + ticket,
      JSON.stringify({ userId, id, jti, sub, exp }),
      'EX',
      300,
    );
    return { url: '/chat/media/' + ticket };
  }

  async stream(ticket: string, range?: string) {
    const json = await this.redis.client.get('chat:media:' + ticket);
    if (!json) throw new ChatError('Attachment URL expired', 404);
    const session = JSON.parse(json) as {
      userId: string;
      id: string;
      jti: string;
      sub: string;
      exp: number;
    };
    if (!this.chat.enabled(session.userId))
      throw new ChatError('Attachment URL expired', 404);
    const [revoked, active] = await Promise.all([
      this.db.invalidatedToken.findUnique({ where: { id: session.jti } }),
      this.db.user.findFirst({
        where: {
          id: session.userId,
          username: session.sub,
          enabled: true,
          accountStatus: 'ACTIVE',
        },
        select: { id: true },
      }),
    ]);
    if (!active || revoked || Date.now() >= session.exp * 1000)
      throw new ChatError('Attachment URL expired', 404);
    const { contentType, storageKey, size } = await this.readable(
      session.userId,
      session.id,
    );
    const { client, bucket } = this.storage;
    if (!range)
      return {
        contentType,
        length: size,
        status: 200,
        stream: await client.getObject(bucket, storageKey),
      };
    const bytes = parseByteRange(range, size);
    if (!bytes) return { status: 416, contentRange: 'bytes */' + size };
    const length = bytes.end - bytes.start + 1;
    return {
      contentType,
      length,
      status: 206,
      contentRange: 'bytes ' + bytes.start + '-' + bytes.end + '/' + size,
      stream: await client.getPartialObject(
        bucket,
        storageKey,
        bytes.start,
        length,
      ),
    };
  }
}
