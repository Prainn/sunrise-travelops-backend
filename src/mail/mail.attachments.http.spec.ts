import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Server } from 'node:http';
import request from 'supertest';
import {
  MAX_DOCUMENT_BYTES,
  validateOutboundPdf,
} from '../media/media.document-format';
import { MailController } from './mail.controller';
import { MailReplies } from './mail.replies';

describe('mail draft PDF upload boundary', () => {
  let app: INestApplication;
  const attach = jest.fn(
    (_thread: string, _draft: string, file: Express.Multer.File) =>
      validateOutboundPdf(file.buffer, file.originalname),
  );
  const id = '6255d31d-676f-4445-96e7-8c080a50e9c1';
  const route = '/mail/threads/' + id + '/drafts/' + id + '/attachments';

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [MailController],
      providers: [{ provide: MailReplies, useValue: { attach } }],
    })
      .useMocker(() => ({}))
      .compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());

  it.each([
    [MAX_DOCUMENT_BYTES, 201],
    [MAX_DOCUMENT_BYTES + 1, 413],
  ])('handles a %i-byte PDF with HTTP %i', async (size, status) => {
    attach.mockClear();
    const bytes = Buffer.alloc(size, 32);
    bytes.write('%PDF-1.4\n');
    bytes.write('%%EOF', size - 5);
    await request(app.getHttpServer() as Server)
      .post(route)
      .attach('file', bytes, 'quote.pdf')
      .expect(status);
    expect(attach).toHaveBeenCalledTimes(status === 201 ? 1 : 0);
  });
});
