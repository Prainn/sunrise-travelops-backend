import type { Fields } from './form-preview';

type Day = NonNullable<Fields['days']>[number];

// Preserve the planner's resource selections when the same row survives an edit.
// No text, summary or model question is used to infer business intent.
export function reconcile(
  f: Fields,
  previous: Fields,
  options: { patch?: Fields } = {},
) {
  for (const day of f.days ?? []) {
    const before = previous.days?.find((d) => d.number === day.number);
    const edited = options.patch?.days?.find((d) => d.number === day.number);
    if (!before || edited) continue;
    for (const visit of day.visits) {
      const same = before.visits.filter((v) => v.name === visit.name);
      if (same.length === 1 && same[0].refId && !visit.manual)
        visit.refId = same[0].refId;
    }
    for (const h of day.hotels) {
      const same = before.hotels.filter(
        (old) => old.name === h.name && old.tier === h.tier,
      );
      if (same.length === 1 && same[0].refId) h.refId = same[0].refId;
    }
  }
}

// Keep a single timeline for the preview and the saved itinerary. A visit in the
// departure city can precede intercity transport, unlike a visit at the destination.
export function arrangeEvents(
  day: Day,
  depart: string,
  visits: { id: string; city?: string }[],
  legs: { id: string; fromCityId: string; toCityId: string }[],
) {
  const events = [
    ...legs.map((leg, i) => ({
      id: leg.id,
      field: day.transport[i],
      leg,
      city: undefined,
    })),
    ...visits.map((visit, i) => ({
      id: visit.id,
      field: day.visits[i],
      leg: undefined,
      city: visit.city,
    })),
  ];
  const specified =
    events.every((e) => e.field.order !== undefined) &&
    new Set(events.map((e) => e.field.order)).size === events.length;
  if (specified) events.sort((a, b) => a.field.order! - b.field.order!);
  else {
    const position = (e: (typeof events)[number]) => {
      if (e.leg)
        return (
          legs.indexOf(e.leg) * 2 +
          (day.transport[legs.indexOf(e.leg)].dropoff ? 2 : 0)
        );
      const leave = legs.findIndex(
        (l) => l.fromCityId === e.city && l.toCityId !== e.city,
      );
      return leave < 0 ? legs.length * 2 - 1 : leave * 2 - 1;
    };
    events.sort((a, b) => position(a) - position(b));
  }
  const reached = new Set([depart]);
  const left = new Set<string>();
  let conflict = false;
  for (const [i, e] of events.entries()) {
    e.field.order = i + 1;
    const city = e.leg?.fromCityId ?? e.city;
    if (
      city &&
      (left.has(city) ||
        (!reached.has(city) &&
          legs.some((l) => l.toCityId === city && l.fromCityId !== city)))
    )
      conflict = true;
    if (e.leg) {
      const { fromCityId, toCityId } = e.leg;
      if (fromCityId !== toCityId) left.add(fromCityId);
      left.delete(toCityId);
      reached.add(toCityId);
    }
  }
  return { ids: events.map((e) => e.id), conflict };
}
