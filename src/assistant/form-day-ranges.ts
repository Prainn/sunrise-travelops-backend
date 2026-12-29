import type { WebsiteConfig } from '../website/website.types';
import { formDay, type Fields } from './form-preview';

const marker =
  /(?:第\s*([\d一二三四五六七八九十两]{1,3})\s*天|D(?:ay)?\s*(\d{1,3}))(?:\s*[-—–~～至到]\s*(?:第\s*([\d一二三四五六七八九十两]{1,3})\s*天|(?:D(?:ay)?\s*)?(\d{1,3})))?/gi;

function ordinal(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits = '零一二三四五六七八九';
  const match = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(
    value,
  );
  if (match)
    return (
      (match[1] ? digits.indexOf(match[1]) : 1) * 10 +
      digits.indexOf(match[2] || '零')
    );
  return digits.indexOf(value.replace('两', '二'));
}

// 只处理从第一天起连续、地点唯一的简写。备选、缺日和复杂活动仍交给常规提取与核对。
export function cityRangePlan(
  text: string,
  config: Pick<WebsiteConfig, 'cities' | 'attractions'>,
) {
  const marks = [...text.matchAll(marker)];
  if (marks[0]?.index !== 0 || !marks.some((m) => m[3] || m[4])) return;
  const days: NonNullable<Fields['days']> = [];
  const transfers: number[] = [];
  for (const [i, mark] of marks.entries()) {
    const first = ordinal(mark[1] ?? mark[2]);
    const last = mark[3] || mark[4] ? ordinal(mark[3] ?? mark[4]) : first;
    const shared =
      first === days.length &&
      first > 1 &&
      last > first &&
      !!(marks[i - 1]?.[3] || marks[i - 1]?.[4]);
    if ((!shared && first !== days.length + 1) || last < first || last > 365)
      return;
    const body = text
      .slice(mark.index + mark[0].length, marks[i + 1]?.index)
      .replace(/^[\s:：]+|[\s，,。；;]+$/g, '');
    const dropoff = /送机$/.test(body);
    if (dropoff && (i !== marks.length - 1 || first !== last)) return;
    const names = body
      .replace(/^(?:在|到|去|返回|回到|前往|抵达)/, '')
      .replace(/[\s，,]*送机$/, '')
      .replace(/(?:周边)?(?:玩玩|游玩|游览|自由活动)$/, '')
      .split(/[和及、]/)
      .map((s) => s.trim());
    const cities = config.cities.filter(
      (c) => c.status === 'enabled' && names.includes(c.nameZh),
    );
    if (cities.length !== 1) return;
    const city = cities[0];
    const visits = names.filter((n) => n !== city.nameZh);
    if (
      visits.length &&
      (first !== last ||
        visits.some(
          (name) =>
            config.attractions.filter(
              (a) =>
                a.status === 'enabled' &&
                a.cityId === city.id &&
                a.nameZh === name,
            ).length !== 1,
        ))
    )
      return;
    if (shared) {
      transfers.push(first);
      days.pop();
    }
    for (let number = first; number <= last; number++) {
      const end = city.nameZh;
      days.push(
        formDay.parse({
          number,
          depart: days.at(-1)?.end ?? end,
          end,
          visits: visits.map((name) => ({ name })),
          transport: dropoff
            ? [
                {
                  name: '送机',
                  from: end,
                  to: end,
                  mode: 'other',
                  dropoff: true,
                },
              ]
            : [],
        }),
      );
    }
  }
  return { days, transfers: transfers.map((number) => days[number - 1]) };
}
