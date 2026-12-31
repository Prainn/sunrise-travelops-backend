import type { Fields } from './form-preview';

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
      /^(?:各晚|每晚|每天|每日|具体)?(?:住宿(?:安排|地点|城市)?|过夜城市|所在城市|路线|行程)(?:安排)?$/u.test(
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
      /^(?:目的地(?:城市)?|(?:只)?(?:想|希望|计划)?(?:游览|游玩|前往|去|到访))(?:为|是|包括|[：:])?/u,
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
