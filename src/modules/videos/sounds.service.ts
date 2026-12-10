import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  NotFoundException,
  StreamableFile,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { StorageService } from '../../infrastructure/storage/storage.service.js';

const run = promisify(execFile);
const audioFormats = 'mp3,mov,aac,wav,ogg,flac';
const videoFormats = 'mov';
export const maxSoundBytes = 20 * 1024 * 1024;
const maxSoundSeconds = 600;
const soundSummary = {
  id: true,
  title: true,
  durationSeconds: true,
  enabled: true,
  createdAt: true,
} as const;

export type SoundMix = {
  soundId: string;
  originalVolume: number;
  musicVolume: number;
};
type Probe = {
  streams: {
    codec_type: string;
    duration?: string;
    disposition?: { attached_pic?: number };
  }[];
  format?: { duration?: string };
};

@Injectable()
export class SoundsService {
  constructor(
    private readonly db: PrismaService,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
  ) {}

  async list(admin: boolean, prefix?: string, after?: string) {
    if (
      (prefix !== undefined && typeof prefix !== 'string') ||
      (after !== undefined && (typeof after !== 'string' || after.length > 36))
    )
      throw new BadRequestException('Invalid sound filter');
    const term = prefix?.trim().slice(0, 100);
    const rows = await this.db.sound.findMany({
      where: {
        ...(!admin && { enabled: true }),
        ...(term && { title: { contains: term } }),
      },
      select: soundSummary,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(after && { cursor: { id: after }, skip: 1 }),
      take: 31,
    });
    return {
      data: rows.slice(0, 30),
      nextCursor: rows.length > 30 ? rows[29].id : null,
    };
  }

  private async find(id: string, admin = false) {
    const sound = await this.db.sound.findFirst({
      where: { id, ...(!admin && { enabled: true }) },
    });
    if (!sound) throw new NotFoundException('Sound not available');
    return sound;
  }

  async update(id: string, enabled: boolean) {
    const result = await this.db.sound.updateMany({
      where: { id },
      data: { enabled },
    });
    if (!result.count) throw new NotFoundException('Sound not available');
    return this.db.sound.findUniqueOrThrow({
      where: { id },
      select: soundSummary,
    });
  }

  async preview(id: string, admin = false) {
    const { objectKey } = await this.find(id, admin);
    try {
      const stream = await this.storage.client.getObject(
        this.storage.bucket,
        objectKey,
      );
      return new StreamableFile(stream, { type: 'audio/mpeg' });
    } catch {
      throw new BadGatewayException('Could not load the sound preview');
    }
  }

  private async probe(input: string, formats: string): Promise<Probe> {
    const { stdout } = await run(
      this.config.get<string>('FFPROBE_PATH') || 'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file,pipe',
        '-format_whitelist',
        formats,
        '-show_entries',
        'stream=codec_type,duration:stream_disposition=attached_pic:format=duration',
        '-of',
        'json',
        input,
      ],
      { timeout: 15000, windowsHide: true },
    );
    return JSON.parse(stdout) as Probe;
  }

  private async ffmpeg(args: string[]) {
    await run(
      this.config.get<string>('FFMPEG_PATH') || 'ffmpeg',
      ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args],
      { timeout: 120000, windowsHide: true },
    );
  }

  async add(title: string, file: Express.Multer.File) {
    if (!file?.size || file.size > maxSoundBytes || !title?.trim())
      throw new BadRequestException(
        'A title and an audio file up to 20 MiB are required',
      );
    const dir = await mkdtemp(join(tmpdir(), 'flashreel-sound-'));
    let buffer: Buffer;
    let durationSeconds: number;
    try {
      const input = join(dir, 'input');
      const output = join(dir, 'sound.mp3');
      await writeFile(input, file.buffer);
      const source = await this.probe(input, audioFormats);
      const audio = source.streams.find(
        (stream) => stream.codec_type === 'audio',
      );
      const duration = Number(audio?.duration || source.format?.duration);
      if (
        !audio ||
        source.streams.some(
          (stream) =>
            stream.codec_type === 'video' && !stream.disposition?.attached_pic,
        ) ||
        !Number.isFinite(duration) ||
        duration <= 0 ||
        duration > maxSoundSeconds
      )
        throw new Error('Invalid audio stream');
      await this.ffmpeg([
        '-protocol_whitelist',
        'file,pipe',
        '-format_whitelist',
        audioFormats,
        '-i',
        input,
        '-map',
        '0:a:0',
        '-map_metadata',
        '-1',
        '-t',
        String(maxSoundSeconds),
        '-c:a',
        'libmp3lame',
        '-b:a',
        '192k',
        '-ac',
        '2',
        '-ar',
        '44100',
        output,
      ]);
      const normalized = await this.probe(output, 'mp3');
      durationSeconds = Number(normalized.format?.duration);
      if (!Number.isFinite(durationSeconds) || durationSeconds <= 0)
        throw new Error('Invalid normalized audio');
      buffer = await readFile(output);
    } catch {
      throw new BadRequestException(
        'Use readable audio no longer than 10 minutes',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const objectKey = 'sounds/' + randomUUID() + '.mp3';
    try {
      await this.storage.client.putObject(
        this.storage.bucket,
        objectKey,
        buffer,
        buffer.length,
        {
          'Content-Type': 'audio/mpeg',
        },
      );
    } catch {
      throw new BadGatewayException('Could not store the sound');
    }
    try {
      return await this.db.sound.create({
        data: { title: title.trim(), objectKey, durationSeconds },
        select: soundSummary,
      });
    } catch (error) {
      await this.storage.client
        .removeObject(this.storage.bucket, objectKey)
        .catch(() => {});
      throw error;
    }
  }

  async render(video: Buffer, mix: SoundMix) {
    const sound = await this.find(mix.soundId);
    const dir = await mkdtemp(join(tmpdir(), 'flashreel-mix-'));
    try {
      const input = join(dir, 'video');
      const track = join(dir, 'sound.mp3');
      const output = join(dir, 'output.mp4');
      await writeFile(input, video);
      const source = await this.probe(input, videoFormats);
      const picture = source.streams.find(
        (stream) =>
          stream.codec_type === 'video' && !stream.disposition?.attached_pic,
      );
      const duration = Number(picture?.duration || source.format?.duration);
      if (
        !picture ||
        !Number.isFinite(duration) ||
        duration <= 0 ||
        duration > 180.1
      )
        throw new BadRequestException(
          'The video with music must be at most 3 minutes',
        );
      await pipeline(
        await this.storage.client.getObject(
          this.storage.bucket,
          sound.objectKey,
        ),
        createWriteStream(track),
      );
      const originalGain = mix.originalVolume / 100;
      const musicGain = mix.musicVolume / 100;
      const hasOriginal =
        originalGain > 0 &&
        source.streams.some((stream) => stream.codec_type === 'audio');
      const format = 'aformat=sample_rates=48000:channel_layouts=stereo';
      const filter = hasOriginal
        ? `[0:a:0]${format},volume=${originalGain},apad[original];[1:a:0]${format},volume=${musicGain}[music];[original][music]amix=inputs=2:normalize=0,alimiter=limit=0.95:level=0:latency=1[out]`
        : `[1:a:0]${format},volume=${musicGain},alimiter=limit=0.95:level=0:latency=1[out]`;
      await this.ffmpeg([
        '-protocol_whitelist',
        'file,pipe',
        '-format_whitelist',
        videoFormats,
        '-i',
        input,
        '-protocol_whitelist',
        'file,pipe',
        '-f',
        'mp3',
        '-stream_loop',
        '-1',
        '-i',
        track,
        '-filter_complex',
        filter,
        '-map',
        '0:V:0',
        '-map',
        '[out]',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-t',
        String(duration),
        '-movflags',
        '+faststart',
        output,
      ]);
      return await readFile(output);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException('Could not mix audio with this video');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
