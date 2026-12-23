import { ConfigService } from '@nestjs/config';
import { MediaConfig } from '../media/media.config';
import { MAX_MANAGEMENT_IMAGE_BYTES } from '../media/media.images';
import { cardExportImage } from './card-export-image';

describe('trip card image export', () => {
  const origin = 'https://media.example';
  const media = new MediaConfig(
    new ConfigService({
      OSS_MEDIA_PUBLIC_ORIGIN: origin,
      OSS_MEDIA_ENVIRONMENT: 'dev',
    }),
  );
  const url =
    origin + '/dev/upload/997a4793-cb8a-4676-a985-efca407a8a45/original.webp';
  afterEach(() => {
    jest.restoreAllMocks();
  });
  it('reads the original without requiring CDN CORS or forwarding guest credentials', async () => {
    const fetch = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response('image', { headers: { 'content-type': 'image/webp' } }),
      );
    const file = await cardExportImage(media, { city: url }, 'city');
    expect(fetch.mock.calls[0][0]).toBe(url);
    expect(fetch.mock.calls[0][1]?.redirect).toBe('error');
    expect(fetch.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(fetch.mock.calls[0][1]?.headers).toBeUndefined();
    expect(file.getHeaders()).toMatchObject({ type: 'image/webp', length: 5 });
  });
  it('does not fetch unknown images, different environments, private paths, or foreign URLs', async () => {
    const fetch = jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('unexpected fetch'));
    for (const image of [
      url.replace('/dev/', '/prod/'),
      url.replace('/upload/', '/whatsapp/'),
      url + '?other',
      url.replace(origin, 'https://other.example'),
      url.replace('original', 'thumbnail'),
    ]) {
      await expect(
        cardExportImage(media, { city: image }, 'city'),
      ).rejects.toMatchObject({ status: 404 });
    }
    await expect(
      cardExportImage(media, { city: url }, 'missing'),
    ).rejects.toMatchObject({ status: 404 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects invalid, oversized and unavailable responses', async () => {
    const fetch = jest.spyOn(global, 'fetch');
    for (const response of [
      new Response('oops', { headers: { 'content-type': 'text/html' } }),
      new Response('oops', {
        headers: {
          'content-type': 'image/jpeg',
          'content-length': String(MAX_MANAGEMENT_IMAGE_BYTES + 1),
        },
      }),
      new Response(null, { status: 404 }),
    ]) {
      fetch.mockResolvedValueOnce(response);
      await expect(
        cardExportImage(media, { city: url }, 'city'),
      ).rejects.toMatchObject({ status: 502 });
    }
  });
});
