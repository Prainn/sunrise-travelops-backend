import { isFullAdministrator, isReservedBoss } from '../auth/account-access';
import { consecutiveServiceDays } from '../website/website-service-dates';
import { contacts, fail, mask, requireAction, type User } from './shared';
import type { Fields } from './form-preview';

export const intakeGreeting =
  '怎么称呼客人？客人来自哪个国家或地区，需要几天服务，想去哪里？可以直接粘贴来信。人数、日期和每天的城市已确定的话，也可以一起发给我。';

// A short name is an answer only when the last question asked just for that
// field. Otherwise an isolated place or country must not become a customer.
export function intakeContacts(text: string, nameRequested: boolean) {
  const personal = contacts(text);
  const spoken = text.match(
    /(?:客户|客人|我)(?:叫|名叫|的名字是)\s*([\p{L}\p{Mark}'’· -]{1,60}?)(?=来自|[，,。！!；;\n]|$)/u,
  );
  const greeting = text.match(
    /\b(?:[Mm]y name is|(?:Hi|Hello)[,，]? I(?:['’]m| am))\s+(\p{Lu}[\p{Ll}'’-]+)(?=[.,!\n]| from\b|$)/u,
  );
  const answer = text.replace(/[。.]$/u, '').trim();
  if (spoken) personal.customerName = spoken[1].trim();
  else if (!personal.customerName && greeting)
    personal.customerName = greeting[1];
  else if (
    nameRequested &&
    !personal.customerName &&
    /^(?:\p{Lu}[\p{Ll}\p{Mark}'’-]{1,29})(?: +\p{Lu}[\p{L}\p{Mark}'’-]{1,29}){0,3}$/u.test(
      answer,
    ) &&
    !['Yes', 'No', 'Unknown', 'Confirm'].includes(answer)
  )
    personal.customerName = answer;
  return {
    personal,
    nameOnly: nameRequested && answer === personal.customerName,
  };
}

// Subsequent notes often mention just a given name or surname. Hide contact
// details first so replacing a name cannot split an email into visible parts.
export function intakeMask(...names: (string | undefined)[]) {
  const parts = new Set<string>();
  const word = /[\p{Script=Latin}\p{Mark}]+/gu;
  for (const name of names) {
    for (const part of name?.match(word) ?? [])
      if (part.length > 1) parts.add(part.toLowerCase());
  }
  return (text: string) => {
    let hidden = mask(text);
    for (const name of names) {
      if (name && !/\p{Script=Latin}/u.test(name))
        hidden = hidden.replaceAll(name, '[客户称呼已隐藏]');
    }
    return hidden.replace(word, (part) =>
      parts.has(part.toLowerCase()) ? '[客户称呼已隐藏]' : part,
    );
  };
}

export function requireIntake(u: User) {
  requireAction(u, 'website:inquiry:list');
  requireAction(u, 'website:inquiry:create');
  requireAction(u, 'website:itinerary:create');
  if (
    !isFullAdministrator(u) &&
    !isReservedBoss(u) &&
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
  if (
    missing.length === 1 &&
    missing[0] === labels.get('customerName') &&
    !other.size
  )
    return '请补充客户称呼，例如“陈女士”或“客户称呼：李明”。';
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
