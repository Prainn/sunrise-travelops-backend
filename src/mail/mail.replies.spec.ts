import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import type { AuthenticatedUser } from '../auth/auth.types';
import { BusinessException } from '../common/exceptions/business.exception';
import * as images from '../media/media.images';
import { MailReplies } from './mail.replies';
import { MailService } from './mail.service';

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

  it('returns the image size error for a 6 MiB PNG upload', async () => {
    const png = Buffer.alloc(6 * 1024 * 1024);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
    await expect(attach('photo.png', png)).rejects.toMatchObject({
      status: 413,
      response: { code: 'MEDIA_TOO_LARGE', message: '图片不能超过 5 MB' },
    });
  });

  it.each([
    ['photo.png', Buffer.from('not an image'), '请选择有效的图片或 PDF'],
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

  it('passes a business exception through with its original details', async () => {
    const error = new BusinessException({
      code: 'VALIDATION_ERROR',
      message: '图片校验失败',
      status: 400,
      details: { field: 'file' },
    });
    jest.spyOn(images, 'prepareImage').mockRejectedValueOnce(error);
    await expect(attach('photo.png', Buffer.from('image'))).rejects.toBe(error);
  });
});
