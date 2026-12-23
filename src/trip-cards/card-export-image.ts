import { StreamableFile } from '@nestjs/common';
import { BusinessException } from '../common/exceptions/business.exception';
import type { MediaConfig } from '../media/media.config';
import {
  MAX_MANAGEMENT_IMAGE_BYTES,
  readImageBytes,
} from '../media/media.images';
import type { Images } from './card-content';

// Only the server-owned snapshot supplies the URL. Never follow a redirect off the media origin.
export async function cardExportImage(
  media: MediaConfig,
  images: Images,
  imageKey: string,
) {
  const url = images[imageKey];
  const env = media.configuredEnvironment;
  const key = url ? URL.parse(url)?.pathname.slice(1) : undefined;
  if (
    !env ||
    !key?.startsWith(env + '/') ||
    !/^(dev|prod)\/upload\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\/original\.(?:jpg|png|webp|gif)$/.test(
      key,
    ) ||
    media.url(key) !== url
  )
    throw new BusinessException({
      status: 404,
      code: 'NOT_FOUND',
      message: 'Trip image unavailable',
    });

  try {
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    const type = response.headers
      .get('content-type')
      ?.split(';')[0]
      .trim()
      .toLowerCase();
    if (
      response.status !== 200 ||
      !type ||
      !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(type)
    ) {
      await response.body?.cancel();
      throw new Error('INVALID_TRIP_IMAGE');
    }
    const bytes = await readImageBytes(response, MAX_MANAGEMENT_IMAGE_BYTES);
    if (!bytes.length) throw new Error('EMPTY_TRIP_IMAGE');
    return new StreamableFile(bytes, { type, length: bytes.length });
  } catch {
    throw new BusinessException({
      status: 502,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Trip image unavailable',
    });
  }
}
