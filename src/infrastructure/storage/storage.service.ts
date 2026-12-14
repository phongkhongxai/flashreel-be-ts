import { Injectable, NotFoundException, BadGatewayException, StreamableFile } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client } from 'minio';

@Injectable()
export class StorageService {
  readonly client: Client;
  readonly publicClient: Client;
  readonly bucket: string;
  private readonly avatarOrigins: Set<string>;
  constructor(config: ConfigService) {
    this.client = new Client({
      endPoint: config.getOrThrow<string>('MINIO_ENDPOINT'),
      port: config.getOrThrow<number>('MINIO_PORT'),
      useSSL: config.getOrThrow<boolean>('MINIO_USE_SSL'),
      accessKey: config.getOrThrow<string>('MINIO_ACCESS_KEY'),
      secretKey: config.getOrThrow<string>('MINIO_SECRET_KEY'),
    });
    this.bucket = config.getOrThrow<string>('MINIO_BUCKET');
    const publicUrl = new URL(config.getOrThrow<string>('MINIO_PUBLIC_URL'));
    if (
      publicUrl.pathname !== '/' ||
      publicUrl.search ||
      publicUrl.hash ||
      publicUrl.username ||
      publicUrl.password
    )
      throw new Error(
        'MINIO_PUBLIC_URL must be an origin without a path, credentials, query or fragment',
      );
    this.publicClient = new Client({
      endPoint: publicUrl.hostname,
      port: Number(
        publicUrl.port || (publicUrl.protocol === 'https:' ? 443 : 80),
      ),
      useSSL: publicUrl.protocol === 'https:',
      accessKey: config.getOrThrow<string>('MINIO_ACCESS_KEY'),
      secretKey: config.getOrThrow<string>('MINIO_SECRET_KEY'),
    });
    const internalScheme = config.getOrThrow<boolean>('MINIO_USE_SSL')
      ? 'https'
      : 'http';
    const internalHost = config.getOrThrow<string>('MINIO_ENDPOINT');
    const internalPort = config.getOrThrow<number>('MINIO_PORT');
    this.avatarOrigins = new Set([
      publicUrl.origin,
      new URL(`${internalScheme}://${internalHost}:${internalPort}`).origin,
    ]);
  }

  isManagedAvatar(url: string): boolean {
    return this.imageKey(url, 'avatars', true) !== null;
  }

  async signedAvatarUrl(url: string | null): Promise<string | null> {
    if (!url) return null;
    const key = this.imageKey(url, 'avatars', true);
    if (!key) return url;
    return this.publicClient.presignedGetObject(this.bucket, key, 900);
  }

  async openImage(url: string | null, directory: 'avatars' | 'thumbnails') {
    const key = this.imageKey(url, directory, directory === 'avatars');
    if (!key) throw new NotFoundException('Image not found');
    try {
      const stat = await this.client.statObject(this.bucket, key);
      const type = String(stat.metaData['content-type'] ?? '').toLowerCase();
      if (!/^image\/(jpeg|png|webp|gif|avif|bmp)$/.test(type))
        throw new NotFoundException('Image format not supported');
      const stream = await this.client.getObject(this.bucket, key);
      return new StreamableFile(stream, { type, length: stat.size });
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (error instanceof NotFoundException || code === 'NoSuchKey' || code === 'NotFound')
        throw new NotFoundException('Image not found');
      throw new BadGatewayException('Image storage unavailable');
    }
  }

  private imageKey(url: string | null, directory: string, checkOrigin: boolean): string | null {
    if (!url) return null;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const prefix = `/${this.bucket}/${directory}/`;
    if (checkOrigin && !this.avatarOrigins.has(parsed.origin)) return null;
    if (!parsed.pathname.startsWith(prefix)) return null;
    try {
      return decodeURIComponent(parsed.pathname.slice(this.bucket.length + 2));
    } catch {
      return null;
    }
  }
}
