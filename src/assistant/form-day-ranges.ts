import { consecutiveServiceDays } from '../website/website-service-dates';

type Interval = {
  number: number;
  through?: number;
  city?: string;
  depart?: string;
  end?: string;
};

// Expand the model's inclusive service-day intervals, without parsing prose.
// A shared boundary joins two adjacent stays. Other duplicates remain visible
// to the form validator rather than silently replacing a day.
export function expandDays<T extends Interval>(
  rows: T[],
  dates?: string[] | null,
) {
  const days: T[] = [];
  const changes: string[] = [];
  for (const row of rows) {
    const last = row.through ?? row.number;
    if (
      last < row.number ||
      last > 365 ||
      days.length + last - row.number >= 365
    ) {
      changes.push('请核对第 ' + row.number + ' 天起的安排范围。');
      continue;
    }
    for (let number = row.number; number <= last; number++) {
      const prior = days.at(-1);
      const previousCity = prior?.end || prior?.city;
      const city = row.end || row.city;
      const shared =
        prior &&
        prior.through === number &&
        row.number === number &&
        last > number &&
        previousCity &&
        city &&
        previousCity !== city &&
        !row.depart &&
        consecutiveServiceDays(dates, number) &&
        Object.keys(prior).every((k) =>
          ['number', 'through', 'city', 'depart', 'end'].includes(k),
        );
      if (shared) {
        days.pop();
        changes.push(
          'D' +
            number +
            ' 同时在两段安排中，已按' +
            previousCity +
            ' → ' +
            city +
            '填写，请核对。',
        );
      }
      const connected =
        prior?.number === number - 1 && consecutiveServiceDays(dates, number);
      days.push({
        ...row,
        number,
        ...(row.city && {
          depart: shared
            ? previousCity
            : row.depart || (connected && previousCity) || row.city,
          end: city,
        }),
      });
    }
  }
  return { days, changes };
}
