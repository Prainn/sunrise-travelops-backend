import {
  HttpException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { isUUID } from 'class-validator';
import type { IncomingMessage, Server } from 'node:http';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { JwtPayload } from '../auth/auth.types';
import { JwtStrategy } from '../auth/jwt.strategy';
import { parseCorsOrigins, parseTrustProxy } from '../config/environment';
import type { ReviewView } from './review.dto';
import { ReviewService } from './review.service';

const path = '/api/website/ai-review-progress';
// Bound the close handshake as well as the wait for the first subscription.
const socketOptions = {
  noServer: true,
  maxPayload: 32768,
  perMessageDeflate: false,
  closeTimeout: 1000,
};
const maxPendingPerIp = 12;
const maxPending = 64;
const maxClients = 256;
interface Subscription {
  type: 'subscribe';
  reviewId: string;
  view: ReviewView;
  accessToken: string;
}
function parseSubscription(text: string): Subscription | null {
  const data = JSON.parse(text) as Partial<Subscription> | null;
  if (
    data?.type !== 'subscribe' ||
    !isUUID(data.reviewId) ||
    !['itinerary', 'management', 'standalone'].includes(data.view ?? '') ||
    typeof data.accessToken !== 'string' ||
    !data.accessToken
  )
    return null;
  return data as Subscription;
}
@Injectable()
export class ReviewSocket implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly sockets = new WebSocketServer(socketOptions);
  private readonly logger = new Logger(ReviewSocket.name);
  private readonly pendingByIp = new Map<string, number>();
  private pending = 0;
  private rejected = 0;
  private timeouts = 0;
  private trustProxy = false;
  private server?: Server;
  private origins: string[] = [];
  private heartbeat?: NodeJS.Timeout;
  private readonly pendingPong = new WeakSet<WebSocket>();

  constructor(
    private readonly adapter: HttpAdapterHost,
    private readonly config: ConfigService,
    private readonly jwt: JwtService,
    private readonly identity: JwtStrategy,
    private readonly reviews: ReviewService,
  ) {}

  onApplicationBootstrap() {
    this.trustProxy =
      parseTrustProxy(this.config.get<string>('TRUST_PROXY')) === 1;
    this.origins = parseCorsOrigins(
      this.config.get<string>('CORS_ORIGIN') ?? '',
    );
    this.server = this.adapter.httpAdapter.getHttpServer() as Server;
    this.server.on('upgrade', this.upgrade);
    this.heartbeat = setInterval(() => {
      if (this.rejected || this.timeouts) {
        this.logger.warn({
          event: 'ai_review_socket_pressure',
          rejected: this.rejected,
          timeouts: this.timeouts,
          pending: this.pending,
          clients: this.sockets.clients.size,
        });
        this.rejected = this.timeouts = 0;
      }
      for (const ws of this.sockets.clients) {
        if (this.pendingPong.has(ws)) ws.terminate();
        else if (ws.readyState === WebSocket.OPEN) {
          this.pendingPong.add(ws);
          ws.ping();
        }
      }
    }, 25000);
    this.heartbeat.unref();
  }

  private readonly upgrade = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => {
    const reject = (status: string) => {
      socket.on('error', () => socket.destroy());
      socket.end(
        `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        () => socket.destroy(),
      );
    };
    if (
      req.url !== path ||
      !req.headers.origin ||
      !this.origins.includes(req.headers.origin)
    )
      return reject('403 Forbidden');

    // Upgrade bypasses Express. Only the single trusted proxy overwrites XFF.
    const forwarded = req.headers['x-forwarded-for'];
    const ip =
      this.trustProxy && typeof forwarded === 'string' && isIP(forwarded)
        ? forwarded
        : (req.socket.remoteAddress ?? 'unknown');
    if (
      this.pending >= maxPending ||
      this.sockets.clients.size >= maxClients ||
      (this.pendingByIp.get(ip) ?? 0) >= maxPendingPerIp
    ) {
      this.rejected++;
      return reject('429 Too Many Requests');
    }
    this.sockets.handleUpgrade(req, socket, head, (ws) => this.open(ws, ip));
  };

  private open(ws: WebSocket, ip: string) {
    this.pending++;
    this.pendingByIp.set(ip, (this.pendingByIp.get(ip) ?? 0) + 1);
    let pending = true;
    const releasePending = () => {
      if (!pending) return;
      pending = false;
      this.pending--;
      const remaining = (this.pendingByIp.get(ip) ?? 1) - 1;
      if (remaining) this.pendingByIp.set(ip, remaining);
      else this.pendingByIp.delete(ip);
      clearTimeout(handshake);
    };
    let unsubscribe: (() => void) | undefined;
    let expiry: NodeJS.Timeout | undefined;
    let stale: NodeJS.Timeout | undefined;
    const handshake = setTimeout(() => {
      this.timeouts++;
      ws.close(4401, 'Authentication required');
    }, 8000);
    ws.on('pong', () => this.pendingPong.delete(ws));
    ws.on('error', () => ws.terminate());
    ws.once('close', () => {
      releasePending();
      clearTimeout(expiry);
      clearTimeout(stale);
      unsubscribe?.();
    });
    ws.once('message', (raw: Buffer, binary) => {
      ws.on('message', () =>
        ws.close(4400, 'Only one subscription per connection'),
      );
      const subscribe = async () => {
        let sub: Subscription | null = null;
        try {
          if (!binary) sub = parseSubscription(raw.toString());
        } catch {
          /* invalid JSON */
        }
        if (!sub) {
          ws.close(4400, 'Invalid subscription');
          return;
        }
        let payload: JwtPayload;
        try {
          payload = await this.jwt.verifyAsync<JwtPayload>(sub.accessToken, {
            secret: this.config.getOrThrow<string>('JWT_SECRET'),
            algorithms: ['HS256'],
          });
          if (!payload.exp || payload.type !== 'access') throw new Error();
        } catch {
          ws.close(4401, 'Invalid access token');
          return;
        }
        if (ws.readyState !== WebSocket.OPEN) return;
        const expiresAt = payload.exp * 1000;
        expiry = setTimeout(
          () => ws.close(4401, 'Access token expired'),
          Math.max(0, expiresAt - Date.now()),
        );
        const { reviewId, view } = sub;
        const permission = {
          management: 'website:ai-review:list',
          standalone: 'website:ai-review:submit',
          itinerary: 'website:itinerary:list',
        }[view];
        let reading = false;
        let dirty = false;
        const wake = () => {
          dirty = true;
          if (!reading) void flush();
        };
        const flush = async () => {
          reading = true;
          try {
            while (dirty && ws.readyState === WebSocket.OPEN) {
              dirty = false;
              const user = await this.identity.validate(payload);
              if (!user.permissions.includes(permission)) {
                ws.close(4403, 'Review unavailable');
                return;
              }
              const r = await this.reviews.progress(reviewId, user, view);
              if (ws.readyState !== WebSocket.OPEN || Date.now() >= expiresAt)
                return;
              releasePending();
              clearTimeout(stale);
              ws.send(
                JSON.stringify({
                  type: 'progress',
                  reviewId,
                  status: r.status,
                  steps: r.steps,
                }),
              );
              if (r.status !== 'running') {
                ws.close(1000, 'Review finished');
                return;
              }
              // An interrupted worker cannot emit completion. Reuse the existing six-minute expiry rule.
              stale = setTimeout(wake, 361000);
            }
          } catch (e) {
            const code = e instanceof HttpException ? e.getStatus() : 500;
            ws.close(
              code === 401 ? 4401 : code === 403 || code === 404 ? 4403 : 1011,
              'Review unavailable',
            );
          } finally {
            reading = false;
          }
        };
        // Register before the initial read; changes during that read request a fresh snapshot.
        unsubscribe = this.reviews.onProgress(reviewId, wake);
        wake();
      };
      void subscribe().catch(() => ws.close(1011, 'Unable to subscribe'));
    });
  }

  onModuleDestroy() {
    this.server?.off('upgrade', this.upgrade);
    clearInterval(this.heartbeat);
    for (const ws of this.sockets.clients) ws.terminate();
    this.sockets.close();
  }
}
