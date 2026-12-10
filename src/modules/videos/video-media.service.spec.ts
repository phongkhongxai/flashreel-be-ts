import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { Readable } from 'node:stream';
import { StorageService } from '../../infrastructure/storage/storage.service.js';
import { VideoMediaService } from './video-media.service.js';
import type { SoundsService } from './sounds.service.js';

const sounds = {} as SoundsService;

describe('video signed URLs', () => {
  it('signs a video object for 15 minutes and leaves null covers empty', async () => {
    const sign = jest
      .fn<() => Promise<string>>()
      .mockResolvedValue('signed-url');
    const service = new VideoMediaService(
      {
        bucket: 'short-videos',
        publicClient: { presignedGetObject: sign },
      } as unknown as StorageService,
      new ConfigService(),
      sounds,
    );
    await expect(
      service.signedUrl('http://old-host/short-videos/videos/clip.mp4'),
    ).resolves.toBe('signed-url');
    expect(sign).toHaveBeenCalledWith('short-videos', 'videos/clip.mp4', 900);
    await expect(service.signedUrl(null)).resolves.toBeNull();
    await expect(
      service.signedUrl('http://host/other-bucket/videos/clip.mp4'),
    ).rejects.toThrow();
  });
});

describe('video streaming', () => {
  const url = 'http://localhost:9000/short-videos/videos/clip.mp4';
  const getObject = jest.fn().mockImplementation(async () => Readable.from(['video']));
  const getPartialObject = jest.fn().mockImplementation(async () => Readable.from(['deo']));
  const service = new VideoMediaService(
    {
      bucket: 'short-videos',
      client: {
        statObject: async () => ({ size: 5 }),
        getObject,
        getPartialObject,
      },
    } as unknown as StorageService,
    new ConfigService(),
    sounds,
  );

  it('supports full requests, byte ranges, and seeks past the end', async () => {
    await expect(service.openVideo(url)).resolves.toMatchObject({
      status: 200, type: 'video/mp4', length: 5,
    });
    expect(getObject).toHaveBeenCalledWith('short-videos', 'videos/clip.mp4');
    await expect(service.openVideo(url, 'bytes=2-')).resolves.toMatchObject({
      status: 206, contentRange: 'bytes 2-4/5', length: 3,
    });
    expect(getPartialObject).toHaveBeenCalledWith('short-videos', 'videos/clip.mp4', 2, 3);
    await expect(service.openVideo(url, 'bytes=-2')).resolves.toMatchObject({
      status: 206, contentRange: 'bytes 3-4/5', length: 2,
    });
    await expect(service.openVideo(url, 'bytes=5-')).resolves.toEqual({
      status: 416, contentRange: 'bytes */5',
    });
  });
});
