import { Type } from 'class-transformer';
import {
  Equals,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  ValidateNested,
} from 'class-validator';
import { mailFail } from './mail.types';

class ReplyAttributes {
  @IsOptional() @Equals(true) bold?: true;
  @IsOptional() @Equals(true) italic?: true;
  @IsOptional() @Equals(true) underline?: true;
  @IsOptional() @Equals(true) strike?: true;
  @IsOptional() @Matches(/^#[0-9a-f]{6}$/i) color?: string;
  @IsOptional() @Matches(/^#[0-9a-f]{6}$/i) background?: string;
  @IsOptional() @IsIn(['bullet', 'ordered']) list?: 'bullet' | 'ordered';
}

export class ReplyTextRun {
  @IsString() insert: string;
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ReplyAttributes)
  attributes?: ReplyAttributes;
}

export function validateReplyContent(body: string, content: ReplyTextRun[]) {
  if (
    content.map((run) => run.insert).join('') !== body + '\n' ||
    content.some((run) => run.attributes?.list && /[^\n]/.test(run.insert))
  ) {
    mailFail('VALIDATION_ERROR', '邮件格式与正文不一致', 400);
  }
}

export function escapeHtml(text: string) {
  return text.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
}

function inlineText(value: string, style: ReplyAttributes) {
  let html = escapeHtml(value);
  if (style.bold) html = '<strong>' + html + '</strong>';
  if (style.italic) html = '<em>' + html + '</em>';
  if (style.underline) html = '<u>' + html + '</u>';
  if (style.strike) html = '<s>' + html + '</s>';
  const css = [];
  if (style.color) css.push('color:' + style.color);
  if (style.background) css.push('background-color:' + style.background);
  return css.length
    ? '<span style="' + css.join(';') + '">' + html + '</span>'
    : html;
}

// The newline ending each editor line carries its list format.
export function renderReplyContent(content: ReplyTextRun[]) {
  const blocks: string[] = [];
  let line = '';
  let firstTextBold: boolean | undefined;
  let inList = false;
  let number = 0;
  for (const { insert, attributes } of content) {
    const style = attributes ?? {};
    const parts = insert.split('\n');
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        if (style.list) {
          if (!inList) {
            blocks.push('<div role="list">');
            inList = true;
          }
          const ordered = style.list === 'ordered';
          const label = ordered ? ++number + '.' : '•';
          const marker =
            ordered && firstTextBold ? '<strong>' + label + '</strong>' : label;
          const width = ordered ? 1 : 28;
          const align = ordered ? 'left' : 'right';
          const layout = ordered ? 'auto' : 'fixed';
          blocks.push(
            '<table role="listitem" width="100%" cellpadding="0" cellspacing="0" border="0" ' +
              `style="margin:0;mso-table-lspace:0pt;mso-table-rspace:0pt;table-layout:${layout};border-collapse:collapse;font:14px/21px Arial,sans-serif"><tr>` +
              `<td width="${width}" align="${align}" valign="top" nowrap style="padding:0;width:${width}px;white-space:nowrap">` +
              `${marker}&nbsp;</td><td valign="top" style="padding:0;white-space:pre-wrap;overflow-wrap:anywhere">` +
              (line || '<br>') +
              '</td></tr></table>',
          );
        } else {
          if (inList) blocks.push('</div>');
          inList = false;
          number = 0;
          blocks.push('<div>' + (line || '<br>') + '</div>');
        }
        line = '';
        firstTextBold = undefined;
      }
      if (part) {
        if (firstTextBold === undefined && part.trim())
          firstTextBold = Boolean(style.bold);
        line += inlineText(part, style);
      }
    }
  }
  if (inList) blocks.push('</div>');
  // 签名前的空行由邮件模板提供，保留正文段落之间的空行。
  while (blocks.at(-1) === '<div><br></div>') blocks.pop();
  return blocks.join('');
}
