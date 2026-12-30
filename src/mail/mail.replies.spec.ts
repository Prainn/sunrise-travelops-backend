import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import type { AuthenticatedUser } from '../auth/auth.types';
import { BusinessException } from '../common/exceptions/business.exception';
import * as images from './mail-image-preview';
import sharp from 'sharp';
import { AliMailProvider } from './alimail.provider';
import { MailRuntime } from './mail-runtime.service';
import { MailReplies } from './mail.replies';
import { MailService } from './mail.service';

describe('mail subject validation on send', () => {
  it.each([
    { originalId: null, subject: '' },
    { originalId: null, subject: ' \t　' },
    { originalId: 'original', subject: '' },
    { originalId: 'original', subject: 'Re: ' },
    { originalId: 'original', subject: ' RE: re :  ' },
  ])(
    'rejects $subject before preparing a draft ($originalId)',
    async (draft) => {
      const query = jest.fn().mockResolvedValueOnce([
        {
          ...draft,
          state: 'draft',
          version: 1,
          recipients: [{ email: 'guest@example.com' }],
          body: 'Hello',
          attachments: [],
        },
      ]);
      const module = await Test.createTestingModule({
        providers: [
          MailReplies,
          {
            provide: DataSource,
            useValue: {
              transaction: (
                run: (manager: { query: typeof query }) => unknown,
              ) => run({ query }),
            },
          },
          {
            provide: MailService,
            useValue: { thread: jest.fn(), writable: jest.fn() },
          },
          { provide: AliMailProvider, useValue: { enabled: true } },
          {
            provide: MailRuntime,
            useValue: {
              state: jest.fn().mockResolvedValue({ outboundEnabled: true }),
            },
          },
        ],
      })
        .useMocker(() => ({}))
        .compile();
      await expect(
        module.get(MailReplies).send('thread', 'draft', { version: 1 }, {
          id: 'author',
        } as AuthenticatedUser),
      ).rejects.toMatchObject({
        status: 400,
        response: { code: 'VALIDATION_ERROR', message: '请填写邮件主题' },
      });
      expect(query).toHaveBeenCalledTimes(1);
    },
  );
});

describe('mail draft attachment validation', () => {
  let replies: MailReplies;
  const transaction = jest.fn();
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      providers: [
        MailReplies,
        {
          provide: DataSource,
          useValue: {
            manager: {
              query: jest.fn().mockResolvedValue([{ state: 'draft' }]),
            },
            transaction,
          },
        },
        {
          provide: MailService,
          useValue: { thread: jest.fn(), writable: jest.fn() },
        },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    replies = module.get(MailReplies);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    expect(transaction).not.toHaveBeenCalled();
  });

  function attach(originalname: string, buffer: Buffer) {
    return replies.attach(
      'thread',
      'draft',
      { originalname, buffer } as Express.Multer.File,
      { id: 'author' } as AuthenticatedUser,
    );
  }

  it('returns the image size error for a PNG one byte over 10 MiB', async () => {
    const png = Buffer.alloc(10 * 1024 * 1024 + 1);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
    await expect(attach('photo.png', png)).rejects.toMatchObject({
      status: 413,
      response: { code: 'MEDIA_TOO_LARGE', message: '图片不能超过 10 MB' },
    });
  });

  it.each([
    [
      'photo.png',
      Buffer.from('not an image'),
      '无法读取图片，请重新导出为 JPG、PNG、WebP 或 GIF 后上传。',
    ],
    ['quote.pdf', Buffer.from('not a pdf'), '仅支持有效的 PDF 文件'],
    ['photo.png', Buffer.alloc(0), '请选择附件'],
    ['quote.pdf', Buffer.alloc(0), '请选择附件'],
  ])(
    'keeps the validation message for %s (%s)',
    async (name, bytes, message) => {
      await expect(attach(name, bytes)).rejects.toMatchObject({
        status: 400,
        response: { code: 'VALIDATION_ERROR', message },
      });
    },
  );

  it('allows long JPEG attachments and keeps the inbound preview limit', async () => {
    const data = await sharp({
      create: { width: 1080, height: 41071, channels: 3, background: 'white' },
    })
      .jpeg()
      .toBuffer();
    expect(await images.validateMailImage(data)).toBe('jpg');
    const preview = (outbound: boolean) =>
      images.renderMailImage(
        new Response(new Uint8Array(data)).body!,
        data.length,
        320,
        outbound,
      );
    expect(await sharp(await preview(true)).metadata()).toMatchObject({
      height: 320,
      format: 'webp',
    });
    await expect(preview(false)).rejects.toMatchObject({ status: 400 });
  });

  it.each([
    [1, 65536],
    [2000, 40001],
  ])('identifies oversized dimensions %i x %i', async (width, height) => {
    const data = await sharp({
      create: { width, height, channels: 3, background: 'white' },
    })
      .png()
      .toBuffer();
    await expect(attach('large.png', data)).rejects.toMatchObject({
      status: 400,
      details: { reason: 'MAIL_IMAGE_DIMENSIONS' },
    });
  });

  it('passes a business exception through with its original details', async () => {
    const error = new BusinessException({
      code: 'VALIDATION_ERROR',
      message: '图片校验失败',
      status: 400,
      details: { field: 'file' },
    });
    jest.spyOn(images, 'validateMailImage').mockRejectedValueOnce(error);
    await expect(attach('photo.png', Buffer.from('image'))).rejects.toBe(error);
  });
});
