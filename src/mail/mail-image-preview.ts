import sharp from 'sharp';
import { MAX_DOCUMENT_BYTES } from '../media/media.document-format';
import { MAX_IMAGE_BYTES } from '../media/media.images';
import { BusinessException } from '../common/exceptions/business.exception';
import { mailFail } from './mail.types';

const IMAGE_NAME = /\.(jpe?g|png|webp|gif|avif|tiff?)$/i;

const MAX_OUTBOUND_PIXELS = 80_000_000;
const MAX_OUTBOUND_SIDE = 65_535;

function invalidMailImage(dimensions: boolean): never {
  throw new BusinessException({
    code: 'VALIDATION_ERROR',
    status: 400,
    message: dimensions
      ? '图片尺寸过大。单边最多 65,535 像素，总计最多 8,000 万像素。请缩小图片或分段上传。'
      : '无法读取图片，请重新导出为 JPG、PNG、WebP 或 GIF 后上传。',
    details: {
      reason: dimensions ? 'MAIL_IMAGE_DIMENSIONS' : 'MAIL_IMAGE_INVALID',
    },
  });
}

export async function validateMailImage(bytes: Buffer) {
  if (bytes.length > MAX_IMAGE_BYTES)
    mailFail('MEDIA_TOO_LARGE', '图片不能超过 10 MB', 413);
  const image = sharp(bytes, {
    limitInputPixels: MAX_OUTBOUND_PIXELS,
    failOn: 'error',
  });
  const meta = await image
    .metadata()
    .catch((error: unknown) =>
      invalidMailImage(
        error instanceof Error && error.message.includes('exceeds pixel limit'),
      ),
    );
  if (
    !['jpeg', 'png', 'webp', 'gif'].includes(meta.format) ||
    !meta.width ||
    !meta.height
  )
    invalidMailImage(false);
  if (Math.max(meta.width, meta.height) > MAX_OUTBOUND_SIDE)
    invalidMailImage(true);
  // Decode the first frame for validation only. The attachment keeps its original bytes.
  await image
    .resize(1, 1, { fit: 'inside' })
    .png()
    .toBuffer()
    .catch(() => invalidMailImage(false));
  return meta.format === 'jpeg' ? 'jpg' : meta.format;
}

export function canPreviewMailImage(name: string, size: number) {
  return size > 0 && size <= MAX_DOCUMENT_BYTES && IMAGE_NAME.test(name);
}

export async function renderMailImage(
  body: ReadableStream<Uint8Array>,
  size: number,
  limit: number,
  outbound: boolean,
) {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > size) throw new Error('MAIL_IMAGE_SIZE');
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
  if (offset !== size) throw new Error('MAIL_IMAGE_SIZE');

  try {
    const image = sharp(bytes, {
      limitInputPixels: outbound ? MAX_OUTBOUND_PIXELS : 40_000_000,
      failOn: 'error',
    });
    const meta = await image.metadata();
    if (
      !['jpeg', 'png', 'webp', 'gif', 'tiff'].includes(meta.format) &&
      !(meta.format === 'heif' && meta.compression === 'av1')
    )
      throw new Error('MAIL_IMAGE_TYPE');
    return await image
      .autoOrient()
      .resize(limit, limit, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
  } catch {
    mailFail('VALIDATION_ERROR', '附件图片格式无效或无法预览', 400);
  }
}
