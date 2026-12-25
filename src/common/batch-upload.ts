import {
  BadRequestException,
  PayloadTooLargeException,
  UseInterceptors,
  applyDecorators,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiBody } from '@nestjs/swagger';
import { BusinessException } from './exceptions/business.exception';

// Batch routes use the ordinary 3 MiB gateway, leaving space for multipart headers.
const maxBytes = 2560 * 1024;
export function BatchUpload() {
  return applyDecorators(
    UseInterceptors(
      FilesInterceptor('files', 10, {
        limits: { fileSize: maxBytes + 1, files: 10, fields: 0 },
      }),
    ),
    ApiConsumes('multipart/form-data'),
    ApiBody({
      schema: {
        type: 'object',
        required: ['files'],
        properties: {
          files: {
            type: 'array',
            minItems: 1,
            maxItems: 10,
            items: { type: 'string', format: 'binary' },
          },
        },
      },
    }),
  );
}
export function checkBatch(files: Express.Multer.File[]) {
  if (!files?.length) throw new BadRequestException('请选择文件');
  if (files.reduce((sum, file) => sum + file.size, 0) > maxBytes)
    throw new PayloadTooLargeException('本批文件超过 2.5 MiB');
}
export async function uploadImages<T>(
  files: Express.Multer.File[],
  upload: (file: Express.Multer.File) => Promise<T>,
) {
  const results: ({ ok: true; value: T } | { ok: false; message: string })[] =
    [];
  // Decode only one image at a time to bound peak memory.
  for (const file of files) {
    try {
      results.push({ ok: true, value: await upload(file) });
    } catch (error) {
      results.push({
        ok: false,
        message:
          error instanceof BusinessException
            ? error.message
            : '图片上传失败，请重试',
      });
    }
  }
  return results;
}
