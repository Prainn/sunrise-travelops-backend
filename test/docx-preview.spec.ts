import sharp from 'sharp';
import { canPreviewDocx } from '../src/media/media.docx-preview';
import { officeZip } from './office-zip.fixture';

const main = 'word/document.xml';
const xml = '<document><p>行程安排</p></document>';

describe('WhatsApp DOCX preview', () => {
  it('accepts stored and compressed Word files with ordinary images', async () => {
    const png = await sharp({
      create: { width: 12, height: 10, channels: 3, background: 'white' },
    })
      .png()
      .toBuffer();
    expect(await canPreviewDocx(officeZip(main))).toBe(true);
    expect(
      await canPreviewDocx(
        officeZip(main, xml, [['word/media/image1.png', png]], true),
      ),
    ).toBe(true);
  });

  it('rejects an image beyond the preview dimensions', async () => {
    const wide = await sharp({
      create: { width: 8193, height: 1, channels: 3, background: 'white' },
    })
      .png()
      .toBuffer();
    expect(
      await canPreviewDocx(
        officeZip(main, xml, [['word/media/large.png', wide]]),
      ),
    ).toBe(false);
  });

  it('refuses unsafe markup, malformed input, invalid images and excessive expansion', async () => {
    for (const data of [
      Buffer.from('invalid'),
      officeZip('xl/workbook.xml'),
      officeZip(main, '<!DOCTYPE document><document/>'),
      officeZip(main, '<p>'.repeat(129) + '</p>'.repeat(129)),
      officeZip(main, '<d>' + '<p/>'.repeat(100000) + '</d>'),
      officeZip(main, xml, [
        ['word/media/invalid.png', Buffer.from('invalid')],
      ]),
      officeZip(main, '<d>' + ' '.repeat(100000) + '</d>', [], true),
      officeZip(main, xml, [[main, Buffer.from(xml)]]),
    ])
      expect(await canPreviewDocx(data)).toBe(false);
  });

  it('checks actual output when the directory understates the size', async () => {
    const bytes = officeZip(main, xml, [], true);
    const header = bytes.lastIndexOf(Buffer.from('504b0102', 'hex'));
    bytes.writeUInt32LE(1, header + 24);
    expect(await canPreviewDocx(bytes)).toBe(false);
  });

  it('limits entry count, declared part sizes and original bytes', async () => {
    const many = officeZip(main);
    many.writeUInt16LE(4097, many.length - 12);
    expect(await canPreviewDocx(many)).toBe(false);
    expect(await canPreviewDocx(Buffer.alloc(20 * 1024 * 1024 + 1))).toBe(
      false,
    );
    expect(
      await canPreviewDocx(
        officeZip(main, '<d>' + ' '.repeat(10 * 1024 * 1024) + '</d>'),
      ),
    ).toBe(false);
  });
});
