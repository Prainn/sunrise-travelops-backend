import { INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { JwtStrategy } from '../auth/jwt.strategy';
import { ReviewService } from './review.service';
import { ReviewSocket } from './review-socket';

describe('AI review socket admission', () => {
  const origin = 'https://review.example.test';
  let app: INestApplication;
  let url: string;
  const clients = new Set<WebSocket>();
  async function start(trustProxy: boolean) {
    const module = await Test.createTestingModule({
      providers: [
        ReviewSocket,
        {
          provide: ConfigService,
          useValue: new ConfigService({
            CORS_ORIGIN: origin,
            TRUST_PROXY: trustProxy ? '1' : 'false',
          }),
        },
        { provide: JwtService, useValue: {} },
        { provide: JwtStrategy, useValue: {} },
        { provide: ReviewService, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    const address = (app.getHttpServer() as Server).address() as AddressInfo;
    url = 'ws://127.0.0.1:' + address.port + '/api/website/ai-review-progress';
  }
  function connect(ip: string, source: string | null = origin) {
    const ws = new WebSocket(url, {
      origin: source ?? undefined,
      headers: { 'X-Forwarded-For': ip },
    });
    clients.add(ws);
    ws.once('close', () => clients.delete(ws));
    return ws;
  }
  afterEach(async () => {
    for (const ws of clients) ws.terminate();
    await app.close();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  it('closes silent subscriptions and reports timeouts on the next heartbeat', async () => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    await start(false);
    const ws = connect('192.0.2.1');
    await once(ws, 'open');
    const closed = once(ws, 'close');
    jest.advanceTimersByTime(8000);
    expect((await closed)[0]).toBe(4401);
    jest.advanceTimersByTime(17000);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'ai_review_socket_pressure',
        timeouts: 1,
        rejected: 0,
      }),
    );
  });
  it('requires approved Origin and ignores untrusted forwarding headers', async () => {
    await start(false);
    for (const source of [null, 'https://other.example.test']) {
      await expect(once(connect('192.0.2.1', source), 'open')).rejects.toThrow(
        '403',
      );
    }
    const first = connect('192.0.2.1');
    await once(first, 'open');
    for (let i = 2; i <= 12; i++) await once(connect('192.0.2.' + i), 'open');
    await expect(once(connect('192.0.2.13'), 'open')).rejects.toThrow('429');
    first.send('invalid');
    expect((await once(first, 'close'))[0]).toBe(4400);
    await once(connect('192.0.2.1'), 'open');
  });
  it('limits pending clients across trusted addresses and recovers on disconnect', async () => {
    await start(true);
    for (let i = 0; i < 64; i++)
      await once(connect('192.0.2.' + ((i % 6) + 1)), 'open');
    await expect(once(connect('192.0.2.7'), 'open')).rejects.toThrow('429');
    const [first] = clients;
    first.close();
    await once(first, 'close');
    await once(connect('192.0.2.7'), 'open');
  });
});
