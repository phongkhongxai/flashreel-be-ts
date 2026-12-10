import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { RedisService } from '../../infrastructure/redis/redis.service.js';

const deadlines = 'chat:presence:deadlines';
const leaseMs = 75000;

// The deadline records whether the online transition was announced and when
// the last foreground connection expires. Updating it atomically prevents
// multiple tabs or multiple Nest instances from emitting the same transition.
const updatePresence = `
local previous = redis.call('ZSCORE', KEYS[2], ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[3])
if ARGV[2] ~= '' then
  if ARGV[4] == '1' then
    redis.call('ZADD', KEYS[1], ARGV[6], ARGV[2])
    redis.call('PEXPIRE', KEYS[1], ARGV[7])
    redis.call('SET', KEYS[3], ARGV[5], 'EX', 2592000)
  elseif redis.call('ZREM', KEYS[1], ARGV[2]) == 1 and redis.call('ZCARD', KEYS[1]) == 0 then
    redis.call('SET', KEYS[3], ARGV[5], 'EX', 2592000)
  end
end
local latest = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
local online = #latest ~= 0
if online then
  redis.call('ZADD', KEYS[2], latest[2], ARGV[1])
else
  redis.call('ZREM', KEYS[2], ARGV[1])
end
if (previous and online) or (not previous and not online) then return {} end
redis.call('INCR', KEYS[4])
local version = redis.call('GET', KEYS[4])
redis.call('SET', KEYS[5], version, 'EX', 2592000)
return {online and 1 or 0, redis.call('GET', KEYS[3]) or '', version}
`;

@Injectable()
export class ChatPresence implements OnModuleDestroy {
  private readonly logger = new Logger(ChatPresence.name);
  private timer?: NodeJS.Timeout;
  private sweeping = false;

  constructor(
    private readonly db: PrismaService,
    private readonly redis: RedisService,
  ) {}

  start() {
    this.timer ??= setInterval(() => {
      void this.sweep();
    }, 2000);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async read(userId: string) {
    const results = await this.redis.client
      .multi()
      .zcount('chat:online:' + userId, Date.now() + 1, '+inf')
      .get('chat:last-seen:' + userId)
      .get('chat:presence:version:' + userId)
      .exec();
    return {
      online: Number(results?.[0]?.[1] ?? 0) > 0,
      lastSeen: (results?.[1]?.[1] as string | null) ?? null,
      version: (results?.[2]?.[1] as string | null) ?? '0',
    };
  }

  private async peers(userId: string, ids?: string[]) {
    const conversations = await this.db.chatConversation.findMany({
      where: {
        status: 'ACCEPTED',
        OR: [{ userLowId: userId }, { userHighId: userId }],
        ...(ids ? { id: { in: ids } } : {}),
      },
      select: { id: true, userLowId: true, userHighId: true },
    });
    const peers = conversations.map((row) => ({
      conversationId: row.id,
      peerId: row.userLowId === userId ? row.userHighId : row.userLowId,
    }));
    if (!peers.length) return peers;
    const peerIds = peers.map(({ peerId }) => peerId);
    const blocks = await this.db.chatBlock.findMany({
      where: {
        OR: [
          { blockerId: userId, blockedId: { in: peerIds } },
          { blockedId: userId, blockerId: { in: peerIds } },
        ],
      },
      select: { blockerId: true, blockedId: true },
    });
    const blocked = new Set(
      blocks.map((row) =>
        row.blockerId === userId ? row.blockedId : row.blockerId,
      ),
    );
    return peers.filter(({ peerId }) => !blocked.has(peerId));
  }

  async snapshot(userId: string, ids: string[]) {
    const peers = await this.peers(userId, ids);
    return Promise.all(
      peers.map(async ({ conversationId, peerId }) => ({
        conversationId,
        ...(await this.read(peerId)),
      })),
    );
  }

  async update(userId: string, connectionId = '', foreground = false) {
    const now = Date.now();
    const transition = (await this.redis.client.eval(
      updatePresence,
      5,
      'chat:online:' + userId,
      deadlines,
      'chat:last-seen:' + userId,
      'chat:presence:revision',
      'chat:presence:version:' + userId,
      userId,
      connectionId,
      now,
      foreground ? 1 : 0,
      new Date(now).toISOString(),
      now + leaseMs,
      leaseMs * 2,
    )) as [0 | 1, string, string] | [];
    if (!transition.length) return;
    const [online, lastSeen, version] = transition;
    const peers = await this.peers(userId);
    if (!peers.length) return;
    const publish = this.redis.client.pipeline();
    for (const { peerId, conversationId } of peers) {
      publish.publish(
        'chat:changes',
        JSON.stringify({
          userId: peerId,
          type: 'presence',
          conversationId,
          online: online === 1,
          lastSeen: lastSeen || null,
          version,
        }),
      );
    }
    await publish.exec();
  }

  private async sweep() {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const expired = await this.redis.client.zrangebyscore(
        deadlines,
        '-inf',
        Date.now(),
        'LIMIT',
        0,
        100,
      );
      await Promise.all(expired.map((userId) => this.update(userId)));
    } catch {
      this.logger.warn('Chat presence expiration check failed');
    } finally {
      this.sweeping = false;
    }
  }
}
