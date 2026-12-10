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
  let inList = false;
  let number = 0;
  for (const { insert, attributes } of content) {
    const style = attributes ?? {};
    const parts = insert.split('\n');
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        if (style.list) {
          // Quill aligns item text 3em (42px) from the body edge at 14px.
          // A fixed marker column also keeps wrapped lines aligned in Outlook.
          if (!inList) {
            blocks.push(
              '<table role="list" width="100%" cellpadding="0" cellspacing="0" border="0" style="table-layout:fixed;border-collapse:collapse;font:14px/21px Arial,sans-serif">',
            );
            inList = true;
          }
          const marker = style.list === 'ordered' ? ++number + '.' : '•';
          blocks.push(
            '<tr role="listitem"><td width="42" align="right" valign="top" style="width:42px;white-space:nowrap">' +
              marker +
              '&nbsp;</td><td valign="top" style="white-space:pre-wrap;overflow-wrap:anywhere">' +
              (line || '<br>') +
              '</td></tr>',
          );
        } else {
          if (inList) blocks.push('</table>');
          inList = false;
          number = 0;
          blocks.push('<div>' + (line || '<br>') + '</div>');
        }
        line = '';
      }
      if (part) line += inlineText(part, style);
    }
  }
  if (inList) blocks.push('</table>');
  return blocks.join('');
}
