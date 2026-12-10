import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomInt, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { StorageService } from '../../infrastructure/storage/storage.service.js';
import { AuthError } from '../auth/auth-error.js';
import { SoundsService, type SoundMix } from './sounds.service.js';

@Injectable()
export class VideoMediaService {
  private readonly logger = new Logger(VideoMediaService.name);
  constructor(
    private readonly storage: StorageService,
    private readonly config: ConfigService,
    private readonly sounds: SoundsService,
  ) {}

  async upload(file: Express.Multer.File, mix?: SoundMix) {
    if (!file?.size)
      throw new AuthError(2003, 'Video format must be MP4 or MOV', 400);
    if (file.size > 300 * 1024 * 1024)
      throw new AuthError(2005, 'Video file must not exceed 300 MB', 400);
    if (
      !/\.(mp4|mov)$/i.test(file.originalname || '') &&
      !['video/mp4', 'video/quicktime'].includes(
        (file.mimetype || '').toLowerCase(),
      )
    )
      throw new AuthError(2003, 'Video format must be MP4 or MOV', 400);
    const content = mix ? await this.sounds.render(file.buffer, mix) : file.buffer;
    const videoUrl = await this.put(
      'videos',
      mix ? file.originalname.replace(/\.[^.]+$/, '') + '.mp4' : file.originalname,
      content,
      mix ? 'video/mp4' : file.mimetype,
    );
    let coverUrl: string | null = null;
    let thumbnail: Buffer | undefined;
    let dir: string | undefined;
    try {
      dir = await mkdtemp(join(tmpdir(), 'flashreel-video-'));
      const input = join(dir, 'input.video');
      const output = join(dir, 'thumbnail.jpg');
      await writeFile(input, content);
      await promisify(execFile)(
        this.config.get<string>('FFMPEG_PATH') || 'ffmpeg',
        [
          '-y',
          '-ss',
          String(randomInt(0, 4)),
          '-i',
          input,
          '-frames:v',
          '1',
          '-q:v',
          '2',
          output,
        ],
        { timeout: 15000 },
      );
      thumbnail = await readFile(output);
    } catch (error) {
      this.logger.warn(
        'Unable to create thumbnail',
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
    if (thumbnail?.length)
      coverUrl = await this.put(
        'thumbnails',
        randomUUID() + '.jpg',
        thumbnail,
        'image/jpeg',
      );
    return { videoUrl, coverUrl };
  }
  private async put(
    directory: string,
    name: string,
    buffer: Buffer,
    contentType: string,
  ): Promise<string> {
    const publicUrl = this.config
      .getOrThrow<string>('MINIO_PUBLIC_URL')
      .replace(/\/$/, '');
    const key =
      directory +
      '/' +
      randomUUID() +
      '-' +
      (name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
    try {
      await this.storage.client.putObject(
        this.storage.bucket,
        key,
        buffer,
        buffer.length,
        { 'Content-Type': contentType || 'application/octet-stream' },
      );
      return publicUrl + '/' + this.storage.bucket + '/' + key;
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String(error.code)
          : 'unknown';
      this.logger.error(`Storage upload failed (code: ${code})`);
      throw new AuthError(2014, 'Cannot upload file', 500);
    }
  }
  async delete(url: string | null): Promise<void> {
    if (!url) return;
    const path = new URL(url).pathname.replace(/^\//, '');
    const prefix = this.storage.bucket + '/';
    const key = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    try {
      await this.storage.client.removeObject(
        this.storage.bucket,
        decodeURIComponent(key),
      );
    } catch {
      throw new AuthError(2014, 'Cannot upload file', 500);
    }
  }
  async signedUrl(url: string | null): Promise<string | null> {
    if (!url) return null;
    const key = this.mediaKey(url);
    return this.storage.publicClient.presignedGetObject(
      this.storage.bucket,
      key,
      900,
    );
  }

  async openVideo(url: string, range?: string) {
    const key = this.mediaKey(url);
    if (!key.startsWith('videos/'))
      throw new AuthError(2014, 'Cannot access file', 500);
    const { client, bucket } = this.storage;
    try {
      const stat = await client.statObject(bucket, key);
      const type = key.toLowerCase().endsWith('.mov') ? 'video/quicktime' : 'video/mp4';
      if (!range) {
        return {
          status: 200,
          type,
          length: stat.size,
          stream: await client.getObject(bucket, key),
        };
      }
      const bytes = parseByteRange(range, stat.size);
      if (!bytes) {
        return { status: 416, contentRange: `bytes */${stat.size}` };
      }
      const { start, end } = bytes;
      const length = end - start + 1;
      return {
        status: 206,
        type,
        length,
        contentRange: `bytes ${start}-${end}/${stat.size}`,
        stream: await client.getPartialObject(bucket, key, start, length),
      };
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'NoSuchKey' || code === 'NotFound')
        throw new AuthError(2001, 'Video file not found', 404);
      this.logger.error(`Video read failed (code: ${code ?? 'unknown'})`);
      throw new AuthError(2014, 'Cannot access file', 502);
    }
  }

  private mediaKey(url: string): string {
    const path = new URL(url).pathname.replace(/^\//, '');
    const prefix = this.storage.bucket + '/';
    if (!path.startsWith(prefix))
      throw new AuthError(2014, 'Cannot access file', 500);
    const key = decodeURIComponent(path.slice(prefix.length));
    if (!key.startsWith('videos/') && !key.startsWith('thumbnails/'))
      throw new AuthError(2014, 'Cannot access file', 500);
    return key;
  }
  signedAvatarUrl(url: string | null): Promise<string | null> {
    return this.storage.signedAvatarUrl(url);
  }

  openCover(url: string | null) {
    return this.storage.openImage(url, 'thumbnails');
  }
}

export function parseByteRange(range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || size <= 0) return null;
  const [, first, last] = match;
  if (!first && !last) return null;
  const start = first ? Number(first) : Math.max(0, size - Number(last));
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
  return start <= end ? { start, end } : null;
}
