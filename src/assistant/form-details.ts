import type { Fields } from './form-preview';

type Day = NonNullable<Fields['days']>[number];
type Group = 'transport' | 'visits' | 'services' | 'meals' | 'hotels';
type Key = {
  name?: string;
  order?: number;
  from?: string;
  to?: string;
  slot?: string;
  mode?: string;
};

// Use only the structured identifiers available on both sides. Never use
// array position: the model can return a subset or re-order the same rows.
function locate(group: Group, previous: Key[], item: Key, single: boolean) {
  if (!Object.keys(item).length) return null;
  if (!previous.length) return undefined;
  if (group === 'hotels' && single) return previous[0];
  if (group === 'meals' && item.slot) {
    const slots = previous.filter((r) => r.slot === item.slot);
    if (slots.length <= 1) return slots[0];
    previous = slots;
  }
  const named = item.name ? previous.filter((r) => r.name === item.name) : [];
  if (named.length === 1) return named[0];
  if (named.length) previous = named;
  else if (item.name && group !== 'transport') return undefined;
  if (item.order !== undefined) {
    const same = previous.filter((r) => r.order === item.order);
    if (same.length === 1) {
      const row = same[0];
      if (
        item.name &&
        row.name &&
        item.name !== row.name &&
        item.mode &&
        item.mode !== row.mode
      )
        return undefined;
      return row;
    }
  }
  if (item.from && item.to) {
    const route = previous.filter(
      (r) => r.from === item.from && r.to === item.to,
    );
    if (route.length === 1 && (!item.name || named.length)) return route[0];
  }
  if (named.length) return null;
  if (item.name || item.order !== undefined) return undefined;
  if (single) return previous[0];
  return item.from && item.to && item.mode ? undefined : null;
}

export function updateDetails<G extends Group>(
  group: G,
  previous: Day[G][number][],
  changes: Partial<Day[G][number]>[] | undefined,
  ambiguous: (index: number) => void,
) {
  if (!changes) return previous;
  if (!changes.length) return [];
  const result: Partial<Day[G][number]>[] = [...previous];
  const matches = changes.map((change) =>
    locate(
      group,
      previous,
      change,
      changes.length === 1 && previous.length === 1,
    ),
  );
  for (const [index, change] of changes.entries()) {
    const match = matches[index];
    if (
      match === null ||
      (match && matches.indexOf(match) !== matches.lastIndexOf(match))
    ) {
      ambiguous(index);
      continue;
    }
    if (match) {
      const i = previous.findIndex((item) => item === match);
      result[i] = { ...previous[i], ...change };
    } else result.push(change);
  }
  return result;
}
