import { isFullAdministrator } from '../auth/account-access';
import { consecutiveServiceDays } from '../website/website-service-dates';
import { fail, requireAction, type User } from './shared';
import type { Fields } from './form-preview';

export const intakeGreeting =
  '怎么称呼客人？客人来自哪个国家或地区，需要几天服务，想去哪里？可以直接粘贴来信。人数、日期和每天的城市已确定的话，也可以一起发给我。';

export function requireIntake(u: User) {
  requireAction(u, 'website:inquiry:list');
  requireAction(u, 'website:inquiry:create');
  requireAction(u, 'website:itinerary:create');
  if (
    !isFullAdministrator(u) &&
    !(
      u.scope === 'website' &&
      (u.roles.includes('BUSINESS_MANAGER') || u.roles.includes('COORDINATOR'))
    )
  )
    fail('当前身份不能通过助手建单', 403);
}

const labels = new Map([
  ['customerName', '客户称呼'],
  ['country', '客源国家或地区'],
  ['plannedDays', '服务天数或服务日期'],
  ['requirements', '客户需求'],
]);

// The same validation used to save the order determines what to ask next.
export function intakeReply(
  fields: Fields,
  preview: {
    issues: string[];
    locations: { field: string; message: string }[];
  },
) {
  const missing: string[] = [];
  const other = new Set(preview.issues);
  for (const { field, message } of preview.locations) {
    const label = labels.get(field);
    if (label && !fields[field as keyof Fields]) {
      missing.push(label);
      other.delete(message);
    }
  }
  if (!preview.issues.length) return '信息已齐，确认创建询盘和行程草稿吗？';
  return [missing.length ? '请补充' + missing.join('、') + '。' : '', ...other]
    .filter(Boolean)
    .join('\n');
}

// Only first-pass model dates are normalized. Explicit manual selections and
// calendars inherited from an existing inquiry retain their original mode.
export function normalizeServiceDates(f: Fields) {
  if (!f.serviceDates?.length) return;
  const dates = [...f.serviceDates].sort();
  if (
    (f.plannedDays && f.plannedDays !== dates.length) ||
    (f.startDate && f.startDate !== dates[0]) ||
    !dates.every((_, i) => !i || consecutiveServiceDays(dates, i + 1))
  )
    return;
  f.startDate = dates[0];
  f.plannedDays = dates.length;
  f.serviceDates = null;
}
