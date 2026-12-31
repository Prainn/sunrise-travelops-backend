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
export function preferenceSummary(text: string, before: Fields, after: Fields) {
  const known = new Set([...cities(before), ...cities(after)]);
  const parts = text.split(/(?<=[。；;\n])/u);
  const kept = parts.filter((part) => {
    const line = part.replace(/[\s。；;]+/gu, '');
    if (!line) return false;
    if (
      /^(?:尚未确定|未定|待确认)(?:各晚|每天|每日)?(?:住宿地点|住宿城市|所在城市|每日路线)$/u.test(
        line,
      )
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
  return kept.join('').trim();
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
