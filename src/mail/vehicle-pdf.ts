import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { MAX_DOCUMENT_BYTES } from '../media/media.document-format';
import {
  MAX_MANAGEMENT_IMAGE_BYTES,
  readImageBytes,
} from '../media/media.images';
import { VehicleGallery } from '../media/vehicle-gallery';
import { mailFail } from './mail.types';

// Only customer-visible inputs affect reuse. Bump the template revision on layout changes.
export function vehiclePdfVersion(vehicle: VehicleGallery) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'vehicle-pdf-v1',
        vehicle.name,
        vehicle.photos.map(({ assetId, description }) => [
          assetId,
          description,
        ]),
      ]),
    )
    .digest('hex');
}

// All text is rasterized with the photo, never interpolated into PDF commands.
function imagePages(pages: { jpeg: Buffer; height: number }[]) {
  const parts: Buffer[] = [];
  const offsets = [0];
  let size = 0;
  function write(data: string | Buffer) {
    parts.push(typeof data === 'string' ? Buffer.from(data) : data);
    size += data.length;
  }
  function object(body: string) {
    const id = offsets.length;
    offsets.push(size);
    write(`${id} 0 obj\n${body}\n`);
  }
  write('%PDF-1.4\n');
  object('<< /Type /Catalog /Pages 2 0 R >>\nendobj');
  object(
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => 3 + i * 3 + ' 0 R').join(' ')}] >>\nendobj`,
  );
  for (const { jpeg, height } of pages) {
    const id = offsets.length;
    const h = height / 2.5;
    object(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 ${h}] /Resources << /XObject << /Photo ${id + 1} 0 R >> >> /Contents ${id + 2} 0 R >>\nendobj`,
    );
    object(
      `<< /Type /XObject /Subtype /Image /Width 1500 /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream`,
    );
    write(jpeg);
    write('\nendstream\nendobj\n');
    const commands = `q 600 0 0 ${h} 0 0 cm /Photo Do Q\n`;
    object(
      `<< /Length ${commands.length} >>\nstream\n${commands}endstream\nendobj`,
    );
  }
  const xref = size;
  write(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (const offset of offsets.slice(1))
    write(String(offset).padStart(10, '0') + ' 00000 n \n');
  write(
    `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
  return Buffer.concat(parts);
}

async function label(
  value: string,
  font: string,
  width: number,
  color: string,
) {
  const escaped = value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  return sharp({
    text: {
      text: `<span foreground="${color}">${escaped}</span>`,
      font,
      width,
      wrap: 'word-char',
      rgba: true,
    },
  })
    .png()
    .toBuffer({ resolveWithObject: true });
}

export async function renderVehiclePdf(vehicle: VehicleGallery) {
  const pages: { jpeg: Buffer; height: number }[] = [];
  const title = await label(vehicle.name, 'sans bold 48', 1180, '#172e42');
  const top = 70 + title.info.height + 36;
  let size = 0;
  const deadline = AbortSignal.timeout(60000);
  // Process one original at a time, including EXIF rotation.
  for (const photo of vehicle.photos) {
    const response = await fetch(photo.originalUrl, {
      redirect: 'error',
      signal: AbortSignal.any([deadline, AbortSignal.timeout(15000)]),
    });
    const bytes = await readImageBytes(response, MAX_MANAGEMENT_IMAGE_BYTES);
    const image = await sharp(bytes, {
      limitInputPixels: 40000000,
      failOn: 'error',
    })
      .rotate()
      .resize(1380, 1660, { fit: 'inside' })
      .flatten({ background: '#fff' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const number = await label(
      `${pages.length + 1} / ${vehicle.photos.length}`,
      'sans 30',
      180,
      '#16776c',
    );
    const caption = photo.description
      ? await label(photo.description, 'sans 36', 1380, '#172e42')
      : null;
    const bottom = top + image.info.height;
    const height = bottom + 60 + (caption ? 28 + caption.info.height : 0);
    const jpeg = await sharp({
      create: { width: 1500, height, channels: 3, background: '#fff' },
    })
      .composite([
        {
          input: {
            create: {
              width: 78,
              height: 7,
              channels: 4,
              background: '#16776c',
            },
          },
          left: 60,
          top: 42,
        },
        { input: title.data, left: 60, top: 70 },
        { input: number.data, left: 1440 - number.info.width, top: 84 },
        {
          input: image.data,
          raw: image.info,
          left: Math.floor((1500 - image.info.width) / 2),
          top,
        },
        ...(caption
          ? [{ input: caption.data, left: 60, top: bottom + 28 }]
          : []),
      ])
      .jpeg({ quality: 90 })
      .toBuffer();
    size += jpeg.length;
    checkPdfSize(size);
    pages.push({ jpeg, height });
  }
  const pdf = imagePages(pages);
  checkPdfSize(pdf.length);
  return pdf;
}

function checkPdfSize(size: number) {
  if (size > MAX_DOCUMENT_BYTES)
    mailFail(
      'VALIDATION_ERROR',
      '车型 PDF 超过 20 MB，请减少图片或压缩后重试',
      413,
    );
}
