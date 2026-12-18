import { Readable } from 'node:stream';
import { SaxesParser } from 'saxes';
import sharp from 'sharp';
import { Entry, fromBufferPromise } from 'yauzl';
import { MAX_DOCUMENT_BYTES } from './media.document-format';

// @types/yauzl still describes 2.x. These are the lazy readers in yauzl 3.4.
declare module 'yauzl' {
  function fromBufferPromise(
    buffer: Buffer,
    options: Options,
  ): Promise<ZipFile>;
  interface ZipFile {
    eachEntry(): AsyncIterable<Entry>;
    openReadStreamPromise(entry: Entry): Promise<Readable>;
  }
}

const MIB = 1024 * 1024;
const MAX_TOTAL = 100 * MIB;
const MAX_PART = 32 * MIB;
const MAX_XML = 10 * MIB;

function refuse(): never {
  throw new Error('Unsafe DOCX preview');
}

/** Validate the bytes served for preview, including files archived before the limits existed. */
export async function canPreviewDocx(bytes: Buffer): Promise<boolean> {
  if (!bytes.length || bytes.length > MAX_DOCUMENT_BYTES) return false;
  const deadline = performance.now() + 5000;
  const names = new Set<string>();
  let total = 0;
  let nodes = 0;
  let imageReferences = 0;
  let largestImage = 0;
  let pixels = 0;
  try {
    const zip = await fromBufferPromise(bytes, {
      strictFileNames: true,
      validateEntrySizes: true,
    });
    try {
      if (zip.entryCount > 4096) return false;
      for await (const entry of zip.eachEntry()) {
        const name = entry.fileName;
        const xml = /\.(xml|rels)$/i.test(name);
        const image =
          !name.endsWith('/') &&
          (/^word\/media\//i.test(name) ||
            /\.(png|jpg|jpeg|gif|webp)$/i.test(name));
        const limit = Math.min(
          xml ? MAX_XML : MAX_PART,
          MAX_TOTAL - total,
          entry.compressedSize * 100,
        );
        if (
          performance.now() > deadline ||
          names.has(name) ||
          entry.isEncrypted() ||
          /(^|\/)vbaProject\.bin$/i.test(name) ||
          !Number.isSafeInteger(entry.uncompressedSize) ||
          entry.uncompressedSize > limit
        )
          return false;
        names.add(name);

        const parser = xml ? new SaxesParser() : undefined;
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let depth = 0;
        parser?.on('doctype', refuse);
        parser?.on('opentag', (tag) => {
          if (/(^|:)(blip|imagedata)$/.test(tag.name)) imageReferences++;

          if (++nodes > 100000 || ++depth > 128) refuse();
        });
        parser?.on('closetag', () => {
          depth--;
        });

        let size = 0;
        const chunks: Buffer[] = [];
        const stream = await zip.openReadStreamPromise(entry);
        for await (const part of stream as AsyncIterable<Buffer>) {
          size += part.length;
          if (size > limit || performance.now() > deadline) return false;
          parser?.write(decoder.decode(part, { stream: true }));
          if (image) chunks.push(part);
        }
        if (size !== entry.uncompressedSize) return false;
        total += size;
        parser?.write(decoder.decode()).close();
        if (image) {
          const info = await sharp(Buffer.concat(chunks), {
            limitInputPixels: 16000000,
          }).metadata();
          const area = info.width * info.height * (info.pages ?? 1);
          pixels += area;
          largestImage = Math.max(largestImage, size);
          if (
            !['jpeg', 'png', 'gif', 'webp'].includes(info.format) ||
            area > 16000000 ||
            info.width > 8192 ||
            info.height > 8192 ||
            pixels > 40000000
          )
            return false;
        }
      }
      return (
        performance.now() <= deadline &&
        // docx-preview may load the same embedded image for every occurrence.
        largestImage * imageReferences <= MAX_TOTAL &&
        names.has('[Content_Types].xml') &&
        names.has('word/document.xml')
      );
    } finally {
      zip.close();
    }
  } catch {
    return false;
  }
}
