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
  let list = '';
  for (const { insert, attributes } of content) {
    const style = attributes ?? {};
    const parts = insert.split('\n');
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        const next =
          style.list === 'ordered' ? 'ol' : style.list === 'bullet' ? 'ul' : '';
        if (list !== next) {
          if (list) blocks.push('</' + list + '>');
          if (next)
            blocks.push('<' + next + ' style="margin:0;padding-left:1.5em">');
          list = next;
        }
        const tag = list ? 'li' : 'div';
        blocks.push('<' + tag + '>' + (line || '<br>') + '</' + tag + '>');
        line = '';
      }
      if (part) line += inlineText(part, style);
    }
  }
  if (list) blocks.push('</' + list + '>');
  return blocks.join('');
}
