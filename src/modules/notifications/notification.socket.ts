import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WebSocket, WebSocketServer } from 'ws';
import { RedisService } from '../../infrastructure/redis/redis.service.js';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { TokenService } from '../auth/token.service.js';

@Injectable()
export class NotificationSocket implements OnModuleDestroy {
  private server?: WebSocketServer;
  private subscriber?: ReturnType<RedisService['client']['duplicate']>;
  private clients = new Map<WebSocket, string>();
  constructor(
    private readonly redis: RedisService,
    private readonly db: PrismaService,
    private readonly tokens: TokenService,
    private readonly config: ConfigService,
  ) {}

  async ticket(token: string) {
    const ticket = randomUUID();
    await this.redis.client.set(
      'notification:ticket:' + ticket,
      token,
      'EX',
      30,
    );
    return { ticket };
  }

  async attach(http: Server) {
    const allowed = this.config
      .getOrThrow<string>('CORS_ORIGINS')
      .split(',')
      .map((x) => x.trim());
    const dev =
      this.config.get('NODE_ENV') !== 'production' && allowed.includes('*');
    const server = (this.server = new WebSocketServer({
      noServer: true,
      maxPayload: 1024,
    }));
    this.subscriber = this.redis.client.duplicate({ lazyConnect: false });
    this.subscriber.on('error', () => {});
    await this.subscriber.subscribe('notifications:change');
    this.subscriber.on('message', (_channel, userId) => {
      for (const [socket, owner] of this.clients) {
        if (
          owner === userId &&
          socket.readyState === WebSocket.OPEN &&
          socket.bufferedAmount < 65536
        )
          socket.send('{"type":"change"}');
      }
    });
    http.on('upgrade', (req, socket, head) => {
      if (req.url !== '/notifications/ws') return;
      const origin = req.headers.origin;
      if (
        origin &&
        !allowed.includes(origin) &&
        !(
          dev &&
          /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(
            origin,
          )
        )
      ) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      server.handleUpgrade(req, socket, head, (client) => this.connect(client));
    });
  }

  private connect(socket: WebSocket) {
    const timeout = setTimeout(() => socket.close(1008), 5000);
    let watchdog: NodeJS.Timeout | undefined;
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearTimeout(timeout);
      clearInterval(watchdog);
      this.clients.delete(socket);
    });
    socket.once('message', (message) => {
      const authenticate = async () => {
        const frame = JSON.parse(message.toString()) as {
          type?: string;
          ticket?: string;
        };
        if (
          frame.type !== 'auth' ||
          !/^[a-f0-9-]{36}$/i.test(frame.ticket ?? '')
        )
          throw Error();
        const token = await this.redis.client.getdel(
          'notification:ticket:' + frame.ticket,
        );
        if (!token) throw Error();
        const session = await this.tokens.verify(token, 'access');
        const validate = async () => {
          await this.tokens.verify(token, 'access');
          if (
            !(await this.db.user.findFirst({
              where: {
                id: session.userId,
                username: session.sub,
                enabled: true,
                accountStatus: 'ACTIVE',
              },
              select: { id: true },
            }))
          )
            throw Error();
        };
        await validate();
        if (socket.readyState !== WebSocket.OPEN) return;
        clearTimeout(timeout);
        this.clients.set(socket, session.userId);
        watchdog = setInterval(() => {
          validate().catch(() => socket.close(1008));
        }, 5000);
        socket.send('{"type":"ready"}');
      };
      authenticate().catch(() => socket.close(1008));
    });
  }

  onModuleDestroy() {
    for (const socket of this.server?.clients ?? []) socket.terminate();
    this.server?.close();
    this.subscriber?.disconnect();
  }
}
