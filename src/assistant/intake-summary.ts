import { z } from 'zod';
import type { Fields } from './form-preview';

// The form has one editable text field. Keep the topics separate while
// the planner is correcting it so a driver change can't rewrite the diet.
const topics = [
  '用车',
  '司机',
  '导游',
  '酒店',
  '随行人员',
  '饮食',
  '无障碍',
  '行李',
  '服务范围',
  '回复方式',
  '预算',
  '时间意向',
  '地点意向',
  '游览偏好',
  '客源说明',
] as const;
export const topicNames = topics.join('、');
export const preferences = z.partialRecord(
  z.enum(topics),
  z.string().trim().min(1).max(20000),
);
export type PreferenceParts = z.infer<typeof preferences>;

export function mergePreferences(
  prior: PreferenceParts,
  patch: PreferenceParts,
  current: string,
) {
  const next = { ...patch };
  // A language-qualified driver can arrive under 用车. Classify it before
  // merging to avoid overwriting a real vehicle request or keeping two drivers.
  const phrase = next.用车;
  if (
    phrase &&
    !next.司机 &&
    /^(?:需要?|请安排|安排|希望有)?[\p{Script=Han}]{1,6}(?:语|文)(?:的|服务的)?(?:司机|驾驶员)[。！]?$/u.test(
      phrase,
    )
  ) {
    next.司机 = phrase;
    delete next.用车;
  }
  const merged = { ...prior, ...next };
  // Preserve an explicitly labelled child's age when the model omitted it.
  // Use only the current message and skip ambiguous or multiple ages.
  if (!/[岁龄]|\byears? old\b/iu.test(preferenceText(merged))) {
    const ages = [
      ...current.matchAll(
        /\b(?:son|daughter|child)\s*[,:(]?\s*aged?\s*[:=]?\s*(\d{1,2})(?!\d|[.-]\d|\s*(?:months?|weeks?|days?)\b)|(?:孩子|小孩|儿子|女儿|儿童)[，,（( ]*(\d{1,2})\s*岁/giu,
      ),
    ];
    if (ages.length === 1) {
      const age = Number(ages[0][1] ?? ages[0][2]);
      if (age > 0 && age < 18)
        merged.随行人员 = [merged.随行人员, '儿童' + age + '岁']
          .filter(Boolean)
          .join('，');
    }
  }
  return merged;
}

export function preferenceText(parts: PreferenceParts) {
  // JSONB does not retain the insertion order of object keys.
  return [...new Set(topics.map((key) => parts[key]).filter(Boolean))].join(
    '；',
  );
}

export function cleanPreferences(
  parts: PreferenceParts,
  before: Fields,
  after: Fields,
  current: string,
) {
  const kept: PreferenceParts = {};
  for (const key of topics) {
    const value = parts[key];
    if (!value) continue;
    let text = preferenceSummary(value, before, after, current).replace(
      /[。；;]+$/u,
      '',
    );
    if (!text) continue;
    if (key === '服务范围' || key === '时间意向') {
      const duration =
        /^(?:仅|只|仅限)?(?:服务)?(\d+|[一二三四五六七八九十])\s*(?:天|日|个服务日)$/u.exec(
          text,
        );
      if (
        duration &&
        (Number(duration[1]) ||
          '零一二三四五六七八九十'.indexOf(duration[1])) === after.plannedDays
      )
        continue;
    }
    // Flash sometimes copies the entire dated transfer list into the
    // driver request. Remove only a repeated schedule, never a date-specific
    // service such as an accessible vehicle on the first day.
    if (after.serviceDates?.length && /\d+月\d+日/u.test(text)) {
      if (key === '服务范围')
        text = text.replace(
          /^(?:仅|只)服务[\d年月日、和及共个天\s]+[，,](?=(?:不提供)?(?:中间|间隔|空档))/u,
          '',
        );
      if (key === '司机' && parts.服务范围) {
        const list =
          /[，,](?:仅|只)服务以下[^：:]+[：:](\d+(?:年|月).+)$/u.exec(text);
        if (list) {
          let rest = list[1];
          for (const city of cities(after)) rest = rest.replaceAll(city, '');
          if (/^[\d年月日、，→到至经途由\s]+$/u.test(rest))
            text = text.slice(0, list.index);
        }
      }
    }
    if (text) kept[key] = text;
  }
  return kept;
}

function cities(fields: Fields) {
  return new Set([
    ...(fields.destinations ?? []),
    ...(fields.days ?? []).flatMap((d) =>
      [d.depart, ...d.via, d.end, d.overnight].filter(Boolean),
    ),
  ]);
}

// A city mentioned with a preference (e.g. an accessible room in Dali)
// carries information. Discard only stand-alone lists and editing instructions.
export function preferenceSummary(
  text: string,
  before: Fields,
  after: Fields,
  current = '',
) {
  const evidence = [before.originalMessage, before.requirements, current].join(
    '\n',
  );
  const known = new Set([...cities(before), ...cities(after)]);
  const parts = text.split(/(?<=[。；;\n])/u);
  const kept = parts.filter((part) => {
    const line = part.replace(/[\s。；;]+/gu, '');
    if (!line) return false;
    // The daily form already shows which stops are unknown. Status alone
    // expires as soon as a planner fills in a night or corrects the route.
    const subject = line.replace(
      /(?:尚未|还未|暂未|未|待|尚待)(?:确定|明确|确认|安排|定下|定)/u,
      '',
    );
    if (
      subject !== line &&
      /^(?:各晚|每晚|每天|每日|具体)?(?:(?:住宿|夜宿|过夜)(?:地点|城市)?|所在城市|路线|行程)(?:安排)?$/u.test(
        subject,
      )
    )
      return false;
    const method =
      /^(?:联系偏好|联系渠道|偏好|请|希望)?(?:回复方式|联系(?:方式)?)?(?:为|是|通过|使用|用|[：:])?(WhatsApp|电子邮件|邮件|Email)(?:回复|联系|沟通)?$/iu.exec(
        line,
      );
    if (
      before.contactChannel &&
      method &&
      !(
        /WhatsApp/iu.test(method[1])
          ? /whats\s*app|\bWA\b/iu
          : /e-?mail|邮件|邮箱/iu
      ).test(evidence)
    )
      return false;
    const status = line
      .split(/[，,]/u)
      .every((item) =>
        /^(?:(?:[一二三四五六七八九十两\d]+个?)?服务日|城市和住宿|其他(?:信息|要求|安排)?|日期|人数|住宿|路线|城市|行程)(?:仍按原顺序|顺序不变|(?:保持|维持)?不变|照旧)$/u.test(
          item,
        ),
      );
    if (status) return false;
    const route = line.replace(
      /^(?:目的地(?:城市)?|仅限|(?:只)?(?:想|希望|计划)?(?:游览|游玩|前往|去|到访))(?:为|是|包括|[：:])?/u,
      '',
    );
    const names = route.split(/(?:[、，,→]|以及|和|及|至|到|途经|经由)/u);
    return !names.every((name) => known.has(name));
  });
  return kept
    .join('')
    .trim()
    .replace(/[；;]$/u, '');
}

// Never silently remove a service request associated with a cancelled stop.
export function removedSummaryCities(
  before: Fields,
  after: Fields,
  pending: string[] = [],
) {
  const current = cities(after);
  return [...new Set([...pending, ...cities(before)])].filter(
    (name) => !current.has(name) && after.requirements?.includes(name),
  );
}
