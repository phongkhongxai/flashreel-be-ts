import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../infrastructure/database/prisma.service.js';
import type { StorageService } from '../../infrastructure/storage/storage.service.js';
import { SoundsService } from './sounds.service.js';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const available = [ffmpeg, ffprobe].every(
  (command) =>
    spawnSync(command, ['-version'], { windowsHide: true }).status === 0,
);
const integration = available ? describe : describe.skip;

integration('video sound mixes with FFmpeg', () => {
  const run = promisify(execFile);
  const sampleRate = 8000;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'flashreel-sound-test-'));
  });
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  function power(signal: Buffer, frequency: number) {
    let real = 0;
    let imaginary = 0;
    for (let index = 0; index < sampleRate / 2; index++) {
      const sample = signal.readInt16LE(index * 2);
      const angle = (2 * Math.PI * frequency * index) / sampleRate;
      real += sample * Math.cos(angle);
      imaginary += sample * Math.sin(angle);
    }
    return Math.hypot(real, imaginary);
  }

  it('normalizes library audio, loops it, mixes both tracks and replaces the original at zero', async () => {
    const clip = join(dir, 'original.mp4');
    const silent = join(dir, 'silent.mp4');
    const wav = join(dir, 'music.wav');
    const fixture = (args: string[]) =>
      run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
    await Promise.all([
      fixture([
        '-f',
        'lavfi',
        '-i',
        'color=s=96x96:r=12:d=3',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=3',
        '-c:v',
        'libx264',
        '-c:a',
        'aac',
        '-shortest',
        clip,
      ]),
      fixture([
        '-f',
        'lavfi',
        '-i',
        'color=s=96x96:r=12:d=3',
        '-c:v',
        'libx264',
        silent,
      ]),
      fixture(['-f', 'lavfi', '-i', 'sine=frequency=880:duration=1', wav]),
    ]);
    let stored: Buffer;
    let sound: { id: string; objectKey: string; durationSeconds: number };
    const db = {
      sound: {
        create: async ({
          data,
        }: {
          data: { objectKey: string; durationSeconds: number };
        }) => (sound = { ...data, id: 'sound' }),
        findFirst: async () => sound,
      },
    } as unknown as PrismaService;
    const storage = {
      bucket: 'fixture',
      client: {
        putObject: async (_bucket: string, _key: string, file: Buffer) => {
          stored = file;
        },
        getObject: async () => Readable.from([stored]),
      },
    } as unknown as StorageService;
    const library = new SoundsService(
      db,
      storage,
      new ConfigService({ FFMPEG_PATH: ffmpeg, FFPROBE_PATH: ffprobe }),
    );
    const buffer = await readFile(wav);
    const added = await library.add('Background music', {
      buffer,
      size: buffer.length,
    } as Express.Multer.File);
    expect(added.durationSeconds).toBeGreaterThanOrEqual(1);

    async function segment(input: string, originalVolume: number) {
      const mix = await library.render(await readFile(input), {
        soundId: added.id,
        originalVolume,
        musicVolume: 60,
      });
      const name = join(dir, 'mixed.mp4');
      const raw = join(dir, 'sample.pcm');
      await writeFile(name, mix);
      await fixture([
        '-ss',
        '2.2',
        '-i',
        name,
        '-t',
        '0.5',
        '-vn',
        '-f',
        's16le',
        '-ac',
        '1',
        '-ar',
        String(sampleRate),
        raw,
      ]);
      return readFile(raw);
    }

    const mixed = await segment(clip, 80);
    const replaced = await segment(clip, 0);
    const silentWithMusic = await segment(silent, 100);
    expect(power(mixed, 440)).toBeGreaterThan(1e6);
    expect(power(mixed, 880)).toBeGreaterThan(1e6);
    expect(power(replaced, 440)).toBeLessThan(power(replaced, 880) / 30);
    expect(power(silentWithMusic, 880)).toBeGreaterThan(1e6);
  }, 30000);
});
