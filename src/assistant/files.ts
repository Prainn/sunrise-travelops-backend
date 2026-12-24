import { read as workbook, utils, type CellObject } from '@e965/xlsx';
import { fromBuffer, type Entry } from 'yauzl';
import { extname } from 'node:path';
import {
  parseInquiryDocument,
  type InquiryDocumentFile,
} from '../inquiries/parse-inquiry-document';
import {
  matchesDocument,
  documentSignature,
} from '../media/media.document-format';
import { fail } from './shared';
import { BusinessException } from '../common/exceptions/business.exception';
export const limits = {
  bytes: 5 * 1024 * 1024,
  rows: 5000,
  suffixes: ['.txt', '.doc', '.docx', '.xls', '.xlsx'],
};
function inspectZip(buffer: Buffer, required: string) {
  return new Promise<boolean>((resolve) =>
    fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return resolve(false);
      let size = 0,
        found = false;
      const reject = () => {
        zip.close();
        resolve(false);
      };
      zip.on('error', reject);
      zip.on('entry', (e: Entry) => {
        size += e.uncompressedSize;
        if (
          size > 32 * 1024 * 1024 ||
          zip.entryCount > 4096 ||
          e.generalPurposeBitFlag & 1 ||
          /vbaProject\.bin$/i.test(e.fileName)
        )
          return reject();
        if (e.fileName === required) found = true;
        zip.readEntry();
      });
      zip.on('end', () => resolve(found));
      zip.readEntry();
    }),
  );
}
export async function segments(file: InquiryDocumentFile) {
  if (!file?.buffer?.length || file.buffer.length > limits.bytes)
    fail('请选择 5 MiB 以内的有效文件', 400);
  const ext = extname(file.originalname).toLowerCase(),
    data = file.buffer,
    parts: { location: string; body: string; warning: string }[] = [];
  if (!limits.suffixes.includes(ext)) fail('请上传 Word、TXT 或 Excel', 400);
  try {
    if (
      ext.endsWith('x') &&
      !(await inspectZip(
        data,
        ext === '.docx' ? 'word/document.xml' : 'xl/workbook.xml',
      ))
    )
      fail('文件加密、含宏、解压过大或格式异常，请检查后重传', 400);
    if (ext.startsWith('.xls')) {
      if (
        ext === '.xls' &&
        (documentSignature(data) !== 'doc' ||
          !['Workbook', 'Book'].some((n) =>
            data.includes(Buffer.from(n + '\0', 'utf16le')),
          ))
      )
        fail('请用 Excel 另存为有效工作簿', 400);
      const book = workbook(data, {
        type: 'buffer',
        cellFormula: true,
        cellHTML: false,
        sheetRows: limits.rows + 1,
      });
      let count = 0;
      for (const name of book.SheetNames) {
        const sheet = book.Sheets[name];
        if (!sheet?.['!ref']) {
          parts.push({ location: name, body: '', warning: '空工作表' });
          continue;
        }
        const range = utils.decode_range(
          String(sheet['!fullref'] ?? sheet['!ref']),
        );
        count += range.e.r + 1;
        if (count > limits.rows || range.e.c >= 200)
          fail('工作簿最多 5000 行、每表最多 200 列，请拆分上传', 400);
        const merged = new Set<number>();
        for (const a of sheet['!merges'] ?? []) {
          for (let i = a.s.r; i <= Math.min(range.e.r, a.e.r); i++)
            merged.add(i);
        }
        for (let r = range.s.r; r <= range.e.r; r++) {
          const cells: string[] = [],
            warnings = merged.has(r) ? ['合并单元格归属待核'] : [];
          for (let c = range.s.c; c <= range.e.c; c++) {
            const addr = utils.encode_cell({ r, c }),
              cell = sheet[addr] as CellObject | undefined;
            if (!cell) continue;
            if (cell.t === 'e' || (cell.f && cell.v == null)) {
              warnings.push(addr + ' 公式结果待核');
              continue;
            }
            if (cell.v != null)
              cells.push(addr + ' ' + utils.format_cell(cell));
          }
          if (cells.length || warnings.length)
            parts.push({
              location:
                name +
                '!' +
                utils.encode_range({ r, c: range.s.c }, { r, c: range.e.c }),
              body: cells.join(' | '),
              warning: warnings.join('，'),
            });
        }
      }
    } else {
      if (
        ext !== '.txt' &&
        !(await matchesDocument(data, ext === '.doc' ? 'doc' : 'docx'))
      )
        fail('Word 格式不匹配', 400);
      const s =
        ext === '.txt'
          ? new TextDecoder('utf-8', { fatal: true }).decode(data)
          : (await parseInquiryDocument(file, limits.bytes)).text;
      let chapter = '';
      s.split(/\r\n?|\n/).forEach((body, i) => {
        if (!body.trim()) return;
        if (
          ext !== '.txt' &&
          /^(第.+[章节]|[一二三四五六七八九十]+、|\d+\. )/.test(body)
        )
          chapter = body.slice(0, 60) + ' ';
        parts.push({
          location:
            ext === '.txt' ? '行 ' + (i + 1) : chapter + '段 ' + (i + 1),
          body,
          warning: '',
        });
      });
    }
    if (
      !parts.length ||
      parts.length > 10000 ||
      parts.some((p) => p.body.includes('\0')) ||
      parts.reduce((n, p) => n + p.body.length, 0) > 500000
    )
      fail(
        '内容为空、含无效字符或过长，请拆分为 50 万字、1 万段以内的资料',
        400,
      );
    return parts;
  } catch (e) {
    if (e instanceof BusinessException) throw e;
    fail('请解除加密、修复文件或另存为 UTF-8 文本后再上传', 400);
  }
}
