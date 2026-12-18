import {
  ConflictException,
  Logger,
  Module,
  RequestMethod,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { ApiExceptionFilter } from '../common/filters/api-exception.filter';
import { WebsiteModule } from '../website/website.module';
import { LynxModule } from './lynx.module';
import { LynxVisit } from './lynx-visit.entity';
import { WebsiteVisitsService } from './website-visits.service';
import { WhatsappRegistryService } from './whatsapp-registry.service';

@Module({})
class NoDatabase {}

describe('public registration limits and monitoring', () => {
  const route = '/v1/whatsapp/register';
  const register = jest.fn().mockResolvedValue(true);
  let app: NestExpressApplication;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
        }),
        ThrottlerModule.forRoot([{ name: 'default', ttl: 60000, limit: 120 }]),
        LynxModule,
      ],
      providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
    })
      .overrideModule(WebsiteModule)
      .useModule(NoDatabase)
      .overrideProvider(getRepositoryToken(LynxVisit))
      .useValue({})
      .overrideProvider(WebsiteVisitsService)
      .useValue({})
      .overrideProvider(WhatsappRegistryService)
      .useValue({ register })
      .compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.set('trust proxy', 1);
    app.setGlobalPrefix('api', {
      exclude: [{ path: route.slice(1), method: RequestMethod.POST }],
    });
    app.useGlobalFilters(new ApiExceptionFilter());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => app.close());
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  it('counts conflicts and guard rejections without recording request data', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    const server = app.getHttpServer();
    const send = (ip = '192.0.2.1') =>
      request(server).post(route).set('X-Forwarded-For', ip).type('form').send({
        whatsapp_reference: 'private-ref',
        website_inquiry_id: 'private-id',
        contract_version: 'v1',
      });
    register
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new ConflictException());
    await send().expect(201);
    await send().expect(200);
    await send().expect(409);
    for (let i = 3; i < 30; i++) await send().expect(201);
    await send()
      .expect('Retry-After', /\d+/)
      .expect(429)
      .expect(({ body }) =>
        expect(body).toMatchObject({ code: 'TOO_MANY_REQUESTS' }),
      );
    expect(register).toHaveBeenCalledTimes(30);
    await send('192.0.2.2').expect(201);
    jest.advanceTimersByTime(60000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({
      event: 'whatsapp_registration_anomaly',
      requests: 32,
      conflicts: 1,
      throttled: 1,
      invalid: 0,
      errors: 0,
    });
    await send().expect(201);
    jest.advanceTimersByTime(60000);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it('reports unusually many validation failures in one window', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    for (let i = 0; i < 10; i++) {
      await request(app.getHttpServer()).post(route).send({}).expect(400);
    }
    jest.advanceTimersByTime(60000);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'whatsapp_registration_anomaly',
        invalid: 10,
        requests: 10,
      }),
    );
  });
});
