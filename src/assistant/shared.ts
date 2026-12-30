import { BusinessException } from '../common/exceptions/business.exception';
import type { AuthenticatedUser } from '../auth/auth.types';
import { z } from 'zod';
import type { DataSource, EntityManager } from 'typeorm';
export type User = AuthenticatedUser;
export const uuid = z.uuid(),
  version = z.int().positive(),
  text = z
    .string()
    .trim()
    .min(1)
    .max(20000)
    .refine((s) => !s.includes('\0'));
export const paging = {
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
};
// Only service-owned SQL goes into select and order. Bind all user values in params.
export async function queryPage<T>(
  db: DataSource,
  { page, pageSize }: { page: number; pageSize: number },
  select: string,
  params: unknown[],
  order: string,
) {
  // Use one snapshot. A page beyond the last row still returns the actual total.
  const [result] = await db.query<{ list: T[]; total: number }[]>(
    `WITH matches AS NOT MATERIALIZED (${select}),
       batch AS (SELECT * FROM matches ORDER BY ${order} LIMIT $${params.length + 1} OFFSET $${params.length + 2})
     SELECT (SELECT count(*)::int FROM matches) total,
       coalesce(json_agg(batch ORDER BY ${order}),'[]') list FROM batch`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return { ...result, page, pageSize };
}
export function fail(
  message: string,
  status = 409,
  details?: Record<string, unknown>,
): never {
  throw new BusinessException({
    message,
    status,
    code:
      status === 404
        ? 'NOT_FOUND'
        : status === 403
          ? 'AUTH_FORBIDDEN'
          : status === 400
            ? 'VALIDATION_ERROR'
            : 'CONFLICT',
    details,
  });
}
export function read<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success)
    fail('请核对输入字段', 400, {
      issues: r.error.issues
        .slice(0, 30)
        .map((i) => ({ field: i.path.join('.'), message: i.message })),
    });
  return r.data;
}
export function requireAction(u: User, key: string) {
  if (!u.permissions.includes(key)) fail('当前身份没有此权限', 403);
}
export function checkVersion(current: number, expected: number) {
  if (current !== expected)
    fail('内容已变化，请重新核对', 409, { currentVersion: current });
}
export async function one<T>(
  m: EntityManager,
  sql: string,
  params: unknown[] = [],
): Promise<T> {
  const [r] = await m.query<T[]>(sql, params);
  if (!r) fail('记录不存在或已不可访问', 404);
  return r;
}
export const tokens = (s: string) => Math.ceil(Buffer.byteLength(s) / 2);
// These patterns protect personal data before any text leaves the application.
const contactPattern =
  /(?:[\w.%+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?\d[\d() -]{6,}\d[xX]?)|((?:护照|证件|passport|身份证)\s*[:：#]?\s*[\w-]+))/gi;
// A greeting is accepted only with a complete, capitalized self-introduction.
const introductionPattern =
  /\b(?:I['’]m|I am|My name is|my name is)\s+([\p{Lu}][\p{L}'’-]+(?:[ \t]+[\p{Lu}][\p{L}'’-]+){1,3})(?=[ \t]*(?:[,，.!。(\n（]|from\b|and\b|with\b|$))/gu;
const namePattern =
  /(?:(?:客户(?:姓名|称呼)?|联系人|客人姓名|姓名|customer|name|guest)\s*[:：]|(?:客户(?:姓名|称呼)|联系人|客人姓名|姓名)\s*(?:填(?:写|为)?|改为|是))\s*([^,，。;；\n]{1,60})|[\u4e00-\u9fff]{1,4}(?:先生|女士|小姐)|(?:Mr|Mrs|Ms)\.?\s+[A-Za-z-]+(?: [A-Za-z-]+)?/gi;
const hiddenName = '[客户称呼已隐藏]';
const hiddenContact = '[联系方式已隐藏]';
const calendarDate = /^\d{4}-\d\d-\d\d$/;

// Contact details stay local. Only the caller supplies user-authored text here.
export function contacts(text: string) {
  const labelled = [...text.matchAll(namePattern)].at(-1);
  const name = (
    labelled?.[1] ??
    labelled?.[0] ??
    [...text.matchAll(introductionPattern)].at(-1)?.[1]
  )?.trim();
  const info = [...text.matchAll(contactPattern)]
    .filter(([value, document]) => !document && !calendarDate.test(value))
    .map(([value]) => value)
    .join(' ');
  return {
    ...(name && ![...name.matchAll(contactPattern)].length
      ? { customerName: name }
      : {}),
    ...(info ? { contactInfo: info } : {}),
  };
}

export function mask(s: string) {
  const names = new Set<string>();
  const hidden = s
    .replace(contactPattern, (v) => (calendarDate.test(v) ? v : hiddenContact))
    .replace(introductionPattern, (_whole, name: string) => {
      names.add(name);
      return hiddenName;
    })
    .replace(namePattern, (whole: string, name?: string) => {
      names.add((name ?? whole).trim());
      return hiddenName;
    });
  // A signature can repeat a name that was already masked in the body.
  if (!names.size) return hidden;
  return hidden
    .split('\n')
    .map((line) => (names.has(line.trim()) ? hiddenName : line))
    .join('\n');
}
export async function audit(
  m: EntityManager,
  u: User,
  action: string,
  recordId: string,
) {
  await m.query(
    "INSERT INTO operation_logs(category,action,success,result,actor_id,actor_name,scope,detail) VALUES ('ai',$1,true,'success',$2,$3,$4,$5)",
    [action, u.id, u.nickname, u.scope, JSON.stringify({ recordId })],
  );
}
