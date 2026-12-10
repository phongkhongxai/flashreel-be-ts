import type { Server } from 'node:http';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WebSocket, WebSocketServer } from 'ws';
import { RedisService } from '../../infrastructure/redis/redis.service.js';

const channel = 'videos:comments:change';
const videoKey = /^[\w-]{1,36}$/;

@Injectable()
export class CommentUpdatesSocket implements OnModuleDestroy {
  private readonly logger = new Logger(CommentUpdatesSocket.name);
  private readonly viewers = new Map<string, Set<WebSocket>>();
  private server?: WebSocketServer;
  private subscriber?: ReturnType<RedisService['client']['duplicate']>;
  private heartbeat?: NodeJS.Timeout;

  constructor(
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  publish(videoId: string) {
    void this.redis.client.publish(channel, videoId.toLowerCase()).catch(() => {
      this.logger.warn('Could not publish reel comment update');
    });
  }

  async attach(http: Server) {
    const allowed = this.config
      .getOrThrow<string>('CORS_ORIGINS')
      .split(',')
      .map((origin) => origin.trim());
    const local =
      this.config.get('NODE_ENV') !== 'production' && allowed.includes('*');
    const server = (this.server = new WebSocketServer({
      noServer: true,
      maxPayload: 512,
    }));
    const subscriber = (this.subscriber = this.redis.client.duplicate({
      lazyConnect: false,
      autoResubscribe: false,
    }));
    let subscribed = false;
    const subscribe = async () => {
      await subscriber.subscribe(channel);
      subscribed = subscriber.status === 'ready';
    };
    subscriber.on('error', () => {});
    subscriber.on('close', () => {
      subscribed = false;
      for (const socket of server.clients) socket.terminate();
    });
    subscriber.on('message', (_channel, videoId) => {
      for (const socket of this.viewers.get(videoId) ?? []) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        if (socket.bufferedAmount >= 65536) socket.terminate();
        else socket.send(JSON.stringify({ type: 'change', videoId }));
      }
    });
    await subscribe();
    subscriber.on('ready', () => {
      void subscribe().catch(() => {
        subscriber.disconnect(true);
      });
    });

    const awaitingPong = new Set<WebSocket>();
    this.heartbeat = setInterval(() => {
      for (const socket of server.clients) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        if (awaitingPong.has(socket)) {
          socket.terminate();
          continue;
        }
        awaitingPong.add(socket);
        socket.ping();
      }
    }, 25000);

    http.on('upgrade', (req, socket, head) => {
      if (req.url !== '/videos/comments/ws') return;
      const origin = req.headers.origin;
      if (
        origin &&
        !allowed.includes(origin) &&
        !(
          local &&
          /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(
            origin,
          )
        )
      ) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      if (!subscribed || subscriber.status !== 'ready') {
        socket.end(
          'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n',
        );
        return;
      }
      server.handleUpgrade(req, socket, head, (client) => {
        client.on('pong', () => awaitingPong.delete(client));
        client.on('close', () => awaitingPong.delete(client));
        this.connect(client);
      });
    });
  }

  private connect(socket: WebSocket) {
    let watching: string | undefined;
    const leave = () => {
      if (!watching) return;
      const room = this.viewers.get(watching);
      room?.delete(socket);
      if (!room?.size) this.viewers.delete(watching);
      watching = undefined;
    };
    socket.on('error', () => socket.terminate());
    socket.on('close', leave);
    socket.on('message', (message, isBinary) => {
      if (isBinary) return socket.close(1008);
      try {
        const frame = JSON.parse(message.toString()) as {
          type?: string;
          videoId?: string | null;
        };
        if (frame.type !== 'watch') return socket.close(1008);
        if (frame.videoId === null) return leave();
        if (typeof frame.videoId !== 'string' || !videoKey.test(frame.videoId))
          return socket.close(1008);
        leave();
        watching = frame.videoId.toLowerCase();
        const room = this.viewers.get(watching) ?? new Set<WebSocket>();
        room.add(socket);
        this.viewers.set(watching, room);
        socket.send(JSON.stringify({ type: 'watching', videoId: watching }));
      } catch {
        socket.close(1008);
      }
    });
  }

  onModuleDestroy() {
    clearInterval(this.heartbeat);
    for (const socket of this.server?.clients ?? []) socket.terminate();
    this.server?.close();
    this.subscriber?.disconnect();
  }
}
