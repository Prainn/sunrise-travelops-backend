import { BusinessException } from '../common/exceptions/business.exception';
import type { AuthenticatedUser } from '../auth/auth.types';
import { z } from 'zod';
import type { EntityManager } from 'typeorm';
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
export function pageOf<T>(
  items: T[],
  { page, pageSize }: { page: number; pageSize: number },
) {
  return {
    list: items.slice((page - 1) * pageSize, page * pageSize),
    total: items.length,
    page,
    pageSize,
  };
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
export const contactPattern =
  /(?:[\w.%+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?\d[\d() -]{6,}\d[xX]?)|(?:护照|证件|passport|身份证)\s*[:：#]?\s*[\w-]+)/gi;
export const namePattern =
  /(?:客户(?:姓名|称呼)?|联系人|客人姓名|姓名|customer|name|guest)\s*[:：]\s*[^,，。;；\n]{1,60}|[\u4e00-\u9fff]{1,4}(?:先生|女士|小姐)|(?:Mr|Mrs|Ms)\.?\s+[A-Za-z-]+(?: [A-Za-z-]+)?/gi;
export function mask(s: string) {
  return s
    .replace(contactPattern, (v) =>
      /^\d{4}-\d\d-\d\d$/.test(v) ? v : '[联系方式已隐藏]',
    )
    .replace(namePattern, '[客户称呼已隐藏]');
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
