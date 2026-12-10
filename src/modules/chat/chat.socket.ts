import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WebSocket, WebSocketServer } from 'ws';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { RedisService } from '../../infrastructure/redis/redis.service.js';
import { TokenService } from '../auth/token.service.js';
import { ChatService } from './chat.service.js';
import { ChatPresence } from './chat-presence.service.js';

type Session = { userId: string; sub: string; exp: number; jti: string };
const loopbackOrigin =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

@Injectable()
export class ChatSocket implements OnModuleDestroy {
  private server?: WebSocketServer;
  private subscriber?: ReturnType<RedisService['client']['duplicate']>;
  private readonly connections = new Map<string, Set<WebSocket>>();

  constructor(
    private readonly chat: ChatService,
    private readonly config: ConfigService,
    private readonly db: PrismaService,
    private readonly redis: RedisService,
    private readonly tokens: TokenService,
    private readonly presence: ChatPresence,
  ) {}

  async ticket(accessToken: string) {
    const { userId, sub, jti, exp } = await this.tokens.verify(
      accessToken,
      'access',
    );
    const ticket = randomUUID();
    await this.redis.client.set(
      'chat:ticket:' + ticket,
      JSON.stringify({ userId, sub, jti, exp }),
      'EX',
      30,
    );
    return { ticket };
  }

  async attach(http: Server) {
    if (!this.chat.enabled()) return;
    const allowed = this.config
      .getOrThrow<string>('CORS_ORIGINS')
      .split(',')
      .map((value) => value.trim());
    const allowLocalOrigin =
      this.config.get<string>('NODE_ENV') !== 'production' &&
      allowed.includes('*');
    const ws = new WebSocketServer({ noServer: true, maxPayload: 2048 });
    this.server = ws;
    this.subscriber = this.redis.client.duplicate({ lazyConnect: false });
    this.subscriber.on('error', () => {});
    await this.subscriber.subscribe('chat:changes');
    this.presence.start();
    this.subscriber.on('message', (_channel, raw) => {
      const event = JSON.parse(raw) as {
        userId: string;
        type: string;
        conversationId?: string;
        online?: boolean;
        lastSeen?: string | null;
        version?: string;
      };
      const data = JSON.stringify({
        type: event.type,
        conversationId: event.conversationId,
        online: event.online,
        lastSeen: event.lastSeen,
        version: event.version,
      });
      for (const socket of this.connections.get(event.userId) ?? []) {
        if (
          socket.readyState !== WebSocket.OPEN ||
          socket.bufferedAmount > 64 * 1024
        )
          continue;
        socket.send(data);
      }
    });
    http.on('upgrade', (request, socket, head) => {
      if (request.url !== '/chat/ws') return;
      const origin = request.headers.origin;
      if (
        origin &&
        !allowed.includes(origin) &&
        !(allowLocalOrigin && loopbackOrigin.test(origin))
      ) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      ws.handleUpgrade(request, socket, head, (client) => this.connect(client));
    });
  }

  private async validate(session: Session) {
    if (!this.chat.enabled(session.userId) || session.exp * 1000 <= Date.now())
      return false;
    const [user, revoked] = await Promise.all([
      this.db.user.findFirst({
        where: {
          id: session.userId,
          username: session.sub,
          enabled: true,
          accountStatus: 'ACTIVE',
        },
        select: { id: true },
      }),
      this.db.invalidatedToken.findUnique({
        where: { id: session.jti },
        select: { id: true },
      }),
    ]);
    return Boolean(user && !revoked);
  }

  private connect(socket: WebSocket) {
    const connectionId = randomUUID();
    let session: Session | null = null;
    let authenticating = false;
    let lastTyping = 0;
    let heartbeatAt = Date.now();
    let lastPresenceCheck = 0;
    let foreground = false;
    let expiry: NodeJS.Timeout | undefined;
    const check = setInterval(() => {
      if (!session || Date.now() - heartbeatAt > 75000) {
        socket.close(1008);
        return;
      }
      this.validate(session)
        .then((valid) => {
          if (!valid) socket.close(1008);
        })
        .catch(() => socket.close(1011));
    }, 5000);

    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearInterval(check);
      clearTimeout(expiry);
      if (!session) return;
      const { userId } = session;
      const others = this.connections.get(userId);
      others?.delete(socket);
      if (!others?.size) this.connections.delete(userId);
      this.presence.update(userId, connectionId, false).catch(() => {});
    });

    socket.on('message', (raw, isBinary) => {
      if (isBinary) {
        socket.close(1003);
        return;
      }
      const handle = async () => {
        const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (!session) {
          if (
            authenticating ||
            frame.type !== 'auth' ||
            typeof frame.ticket !== 'string' ||
            frame.ticket.length !== 36
          ) {
            socket.close(1008);
            return;
          }
          authenticating = true;
          const ticket = await this.redis.client.getdel(
            'chat:ticket:' + frame.ticket,
          );
          const candidate = ticket && (JSON.parse(ticket) as Session);
          if (!candidate || !(await this.validate(candidate))) {
            socket.close(1008);
            return;
          }
          if (socket.readyState !== WebSocket.OPEN) return;
          session = candidate;
          const set =
            this.connections.get(session.userId) ?? new Set<WebSocket>();
          set.add(socket);
          this.connections.set(session.userId, set);
          const delay = Math.min(
            2147483647,
            Math.max(0, session.exp * 1000 - Date.now()),
          );
          expiry = setTimeout(() => socket.close(1008), delay);
          socket.send(JSON.stringify({ type: 'ready' }));
          return;
        }
        const userId = session.userId;
        if (frame.type === 'heartbeat') {
          heartbeatAt = Date.now();
          const next = frame.foreground === true;
          if (next === foreground && heartbeatAt - lastPresenceCheck < 1000)
            return;
          foreground = next;
          lastPresenceCheck = heartbeatAt;
          await this.presence.update(userId, connectionId, foreground);
          return;
        }
        if (
          frame.type !== 'typing' ||
          typeof frame.conversationId !== 'string' ||
          Date.now() - lastTyping < 2000
        )
          return;
        lastTyping = Date.now();
        if (!(await this.validate(session))) {
          socket.close(1008);
          return;
        }
        const row = await this.chat.getConversation(
          this.db,
          userId,
          frame.conversationId,
        );
        const peer = this.chat.peer(row, userId);
        if (
          row.status !== 'ACCEPTED' ||
          (await this.chat.blocked(this.db, userId, peer)).blocked
        )
          return;
        await this.redis.client.publish(
          'chat:changes',
          JSON.stringify({
            userId: peer,
            type: 'typing',
            conversationId: row.id,
          }),
        );
      };
      handle().catch(() => socket.close(1008));
    });
  }

  onModuleDestroy() {
    for (const client of this.server?.clients ?? []) client.terminate();
    this.server?.close();
    this.subscriber?.disconnect();
  }
}
