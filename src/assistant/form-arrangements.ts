import { isDeepStrictEqual } from 'node:util';
import type { Fields } from './form-preview';

type Day = NonNullable<Fields['days']>[number];

// Complete endpoints only when the structured route identifies a single city.
// A name or note never determines the mode or whether the client booked a car.
function localTransfers(day: Day, privateCar: boolean) {
  const cities = new Set(
    [
      day.depart,
      day.end,
      day.overnight,
      ...day.via,
      ...day.transport.flatMap((t) => [t.from, t.to]),
    ].filter(Boolean),
  );
  const [city] = cities;
  if (
    cities.size !== 1 ||
    day.via.length ||
    day.transport.some((t) => t.mode === 'hsr' || t.mode === 'flight')
  )
    return;
  if (privateCar && !day.transport.length && day.depart && day.end) {
    day.transport.push({
      name: '市内专车',
      mode: 'private_vehicle',
      from: city,
      to: city,
      fee: 'UNKNOWN',
      pickup: false,
      dropoff: false,
      order: 0,
    });
  }
  for (const leg of day.transport) {
    if (leg.pickup || leg.dropoff) {
      day.depart ||= city;
      day.end ||= city;
    }
    if (
      !day.depart ||
      !day.end ||
      !(leg.pickup || leg.dropoff || leg.mode === 'private_vehicle')
    )
      continue;
    leg.from ||= city;
    leg.to ||= city;
  }
}

// Preserve the planner's resource selections when the same row survives an edit.
// No text, summary or model question is used to infer business intent.
export function reconcile(
  f: Fields,
  previous: Fields,
  options: {
    privateCar?: boolean;
    patch?: Fields;
    manualOnly?: boolean;
  } = {},
) {
  const { patch, privateCar = false } = options;
  for (const day of f.days ?? []) {
    const before = previous.days?.find((d) => d.number === day.number);
    const edited = patch?.days?.find((d) => d.number === day.number);
    const routeEdited =
      edited &&
      (!before ||
        !isDeepStrictEqual(edited.transport, before.transport) ||
        !isDeepStrictEqual(edited.visits, before.visits) ||
        edited.depart !== before.depart ||
        edited.end !== before.end ||
        !isDeepStrictEqual(edited.via, before.via));
    if (
      !options.manualOnly &&
      !routeEdited &&
      (!isDeepStrictEqual(before, day) || privateCar)
    ) {
      localTransfers(day, privateCar);
    }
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
