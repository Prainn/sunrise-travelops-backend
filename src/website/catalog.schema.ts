import { z } from 'zod';
import { BusinessException } from '../common/exceptions/business.exception';

export function reject(
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new BusinessException({
    code: 'VALIDATION_ERROR',
    status: 400,
    message,
    details,
  });
}
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success)
    reject('请核对资源字段', {
      issues: result.error.issues
        .slice(0, 20)
        .map((i) => ({ field: i.path.join('.'), message: i.message })),
    });
  return result.data;
}
export const today = () =>
  new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const id = z.uuid(),
  name = z.string().trim().min(1).max(150),
  note = z.string().trim().min(1).max(2000).optional();
const flag = z.boolean().optional(),
  positive = z.int().positive().max(1000000),
  minutes = positive.optional();
const date = z.iso.date(),
  time = z.iso.time({ precision: -1 }),
  url = z.httpUrl().max(2000).optional();
const decimal = z.string().regex(/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/);
export const money = decimal.transform((s) => {
  const [yuan, fen = ''] = s.split('.');
  return yuan + '.' + fen.padEnd(2, '0');
});
const status = z.enum(['enabled', 'disabled']);
const labels = z.array(name).max(100).optional();
const unique = <T extends z.ZodType>(s: T, max = 500) =>
  z
    .array(s)
    .max(max)
    .refine((a) => new Set(a).size === a.length, '不能重复');
const weekdays = unique(z.int().min(1).max(7))
  .refine((days) => days.length > 0)
  .optional();
const evidence = z
  .strictObject({
    source: note,
    sourceUrl: url,
    checkedOn: date
      .refine((d) => d <= today(), '核实日不能晚于今天')
      .optional(),
    validFrom: date.optional(),
    validTo: date.optional(),
    pending: flag,
    notes: note,
  })
  .refine(
    (v) => !v.validFrom || !v.validTo || v.validFrom <= v.validTo,
    '适用期倒置',
  )
  .optional();
const detail = { id, evidence };
const base = { ...detail, status };
const profile = { ...detail, aliases: labels };
const named = { ...base, nameZh: name, nameEn: name, aliases: labels };
const rows = <T extends z.ZodType>(s: T) => z.array(s).max(500).optional();
const placeType = z.enum([
  'airport',
  'station',
  'bus_station',
  'pier',
  'center',
  'area',
  'town',
  'village',
  'gate',
  'meeting',
  'parking',
  'other',
]);
const place = z.strictObject({
  ...named,
  cityId: id,
  type: placeType,
  parentId: id.optional(),
  address: note,
  mapSource: note,
  mapUrl: url,
  mapId: note,
  coordinates: z
    .strictObject({
      lng: z.number().min(-180).max(180),
      lat: z.number().min(-90).max(90),
      system: name,
    })
    .optional(),
  pickup: note,
  advanceMinutes: minutes,
  waitMinutes: minutes,
  parking: note,
  walkMinutes: minutes,
  features: note,
  dining: note,
  access: note,
  lodging: note,
  attractionId: id.optional(),
  gateDirection: z.enum(['in', 'out', 'both']).optional(),
  recommended: flag,
});
const city = z.strictObject({
  ...profile,
  overview: note,
  minDays: minutes,
  recommendedDays: minutes,
  maxDays: minutes,
  bestMonths: unique(z.int().min(1).max(12)).optional(),
  areaIds: unique(id).optional(),
  tips: note,
  lodging: note,
  arrivals: rows(
    z.strictObject({
      ...detail,
      hubId: id,
      journeyId: id.optional(),
      advice: note,
    }),
  ),
});
const hotel = z.strictObject({
  ...profile,
  areaId: id.optional(),
  grade: note,
  lodgingType: note,
  assessment: note,
  directAccess: flag,
  vehicleTypes: labels,
  parkingAvailable: flag,
  parking: note,
  dropOffId: id.optional(),
  walkMeters: minutes,
  walkMinutes: minutes,
  transfer: note,
  breakfast: flag,
  rateIncludesBreakfast: flag,
  meals: flag,
  advanceBooking: flag,
  hotWater: flag,
  power: note,
  hygiene: note,
  soundproofing: note,
});
const endpoint = z.strictObject({ cityId: id, kind: z.literal('city') }).or(
  z.strictObject({
    cityId: id,
    kind: z.enum(['place', 'attraction', 'hotel']),
    id,
  }),
);
const travelMode = z.enum([
  'private_vehicle',
  'taxi',
  'bus',
  'shuttle',
  'walk',
  'rail',
  'flight',
  'other',
]);
const estimate = z.strictObject({
  ...detail,
  kind: z.enum(['map', 'experience', 'peak', 'buffer']),
  minMinutes: positive,
  maxMinutes: minutes,
  vehicleType: note,
  conditions: note,
});
const expense = z.strictObject({
  ...detail,
  mode: travelMode,
  unit: z.enum(['vehicle', 'person', 'time']),
  amount: money.optional(),
  min: money.optional(),
  max: money.optional(),
  conditions: note,
});
const journey = z.strictObject({
  ...base,
  nameZh: name,
  nameEn: name.optional(),
  from: endpoint,
  to: endpoint,
  routeId: id.optional(),
  mode: travelMode,
  distanceKm: decimal.optional(),
  estimates: rows(estimate),
  expenses: rows(expense),
  roads: labels,
  vehicleTypes: labels,
  restrictions: note,
  stops: rows(
    z.strictObject({
      ...detail,
      kind: z.enum(['board', 'alight', 'transfer', 'stop']),
      placeId: id.optional(),
      label: note,
      walkMinutes: minutes,
    }),
  ),
  transit: z
    .strictObject({
      line: name,
      first: time.optional(),
      last: time.optional(),
      nextDay: flag,
      intervalMinutes: minutes,
      dispatch: note,
    })
    .optional(),
});
const service = z.enum(['normal', 'suspended', 'unknown']);
const train = z.strictObject({
  ...base,
  linkId: id,
  number: name.toUpperCase(),
  type: z.enum(['hsr', 'emu', 'intercity', 'other']),
  fromStationId: id,
  toStationId: id,
  originId: id.optional(),
  terminalId: id.optional(),
  viaIds: unique(id).optional(),
  departure: time,
  arrival: time,
  dayOffset: z.int().min(0).max(30).default(0),
  service,
  start: date.optional(),
  end: date.optional(),
  weekdays,
  added: unique(date).optional(),
  cancelled: unique(date).optional(),
  fares: rows(
    z.strictObject({ ...detail, seat: name, price: money.optional() }),
  ),
});
export const batch = z
  .strictObject({
    version: z.int().nonnegative(),
    ids: unique(id, 200).refine((a) => a.length > 0),
    status: status.optional(),
    pending: flag,
    start: date.optional(),
    end: date.optional(),
  })
  .refine(
    (b) => !!b.status || b.pending !== undefined || !!b.start || !!b.end,
    '请选择要修改的字段',
  );
const direction = z.enum(['one_way', 'round_trip', 'full']);
const reservation = z
  .strictObject({
    required: flag,
    channels: labels,
    earliestDays: z.int().nonnegative().optional(),
    latestDays: z.int().nonnegative().optional(),
    cutoff: time.optional(),
    realName: flag,
    originalDocument: flag,
    documents: labels,
    passport: flag,
    onsite: flag,
    refund: note,
    instructions: note,
  })
  .optional();
const ticket = z.strictObject({
  ...detail,
  name,
  componentId: id.optional(),
  category: name.optional(),
  audience: note,
  unit: z.enum(['person', 'time', 'group', 'vehicle']).optional(),
  direction: direction.optional(),
  requirement: z
    .enum(['required', 'conditional', 'recommended', 'optional'])
    .optional(),
  conditions: note,
  pricing: z.enum(['fixed', 'percent', 'free', 'unknown']),
  amount: money.optional(),
  percent: z.number().positive().max(100).optional(),
  baseTicketId: id.optional(),
  channel: z.enum(['listed', 'online', 'onsite', 'group']).optional(),
  minPeople: minutes,
  bundle: rows(z.strictObject({ id, ticketId: id, quantity: positive })),
  reservation,
});
const policy = z.strictObject({
  ...detail,
  ticketId: id,
  relation: z.enum(['all', 'any']),
  benefit: note,
  conditions: z
    .array(
      z.strictObject({
        id,
        kind: z.enum(['age', 'height_cm', 'identity', 'document', 'other']),
        min: z.number().nonnegative().optional(),
        max: z.number().nonnegative().optional(),
        includeMin: flag,
        includeMax: flag,
        description: note,
      }),
    )
    .min(1)
    .max(50),
});
const slot = { start: time, end: time, nextDay: flag };
const opening = z.strictObject({
  ...detail,
  level: z.enum(['weekly', 'season', 'date']),
  weekdays,
  closed: flag,
  reason: note,
  start: time.optional(),
  end: time.optional(),
  nextDay: flag,
  stopSales: time.optional(),
  lastEntry: time.optional(),
  targetId: id.optional(),
});
const session = z.strictObject({
  ...detail,
  ...slot,
  activity: name,
  location: note,
  placeId: id.optional(),
  experienceId: id.optional(),
  ticketId: id.optional(),
  weekdays,
  reservation,
});
const experience = z.strictObject({
  ...detail,
  name,
  kind: z.enum([
    'transport',
    'hike',
    'experience',
    'show',
    'facility',
    'service',
  ]),
  componentId: id.optional(),
  ticketId: id.optional(),
  from: note,
  to: note,
  via: labels,
  viaPlaceIds: unique(id).optional(),
  distanceKm: decimal.optional(),
  distanceBasis: direction.optional(),
  durationMinutes: minutes,
  durationBasis: direction.optional(),
  surface: note,
  difficulty: note,
  audience: note,
  location: note,
  restrictions: note,
  heightMeters: decimal.optional(),
  lengthMeters: decimal.optional(),
  weather: note,
  maintenance: note,
  price: money.optional(),
  content: note,
  reservation,
  inclusions: rows(
    z.strictObject({ id, name, quantity: decimal.optional(), spec: note }),
  ),
});
const attraction = z.strictObject({
  ...profile,
  areaId: id.optional(),
  reservation,
  referenceTicketId: id.optional(),
  tickets: rows(ticket),
  policies: rows(policy),
  visits: rows(
    z.strictObject({
      ...detail,
      kind: z.enum(['basic', 'recommended', 'extra']),
      minMinutes: minutes,
      standardMinutes: minutes,
      maxMinutes: minutes,
      preferredTime: note,
      componentIds: unique(id).optional(),
      includesQueue: flag,
      includesTransport: flag,
      included: note,
    }),
  ),
  queueMinutes: minutes,
  transportMinutes: minutes,
  openings: rows(opening),
  sessions: rows(session),
  experiences: rows(experience),
  audience: note,
  intensity: note,
  accessible: flag,
  accessibility: note,
  surface: note,
  facilities: note,
  bestSeason: note,
  seasonLimits: note,
  observations: rows(
    z.strictObject({
      ...detail,
      year: z.int().min(1000).max(9999),
      start: date.optional(),
      end: date.optional(),
      period: note,
    }),
  ),
});
export const profiles = {
  cities: city,
  hotels: hotel,
  attractions: attraction,
  routes: z.strictObject(detail),
};
export const standalone = { places: place, journeys: journey, trains: train };
export const schemas = { ...profiles, ...standalone };
export type Group = keyof typeof schemas;
export type Catalog = { [K in Group]: z.infer<(typeof schemas)[K]>[] };
export type Train = Catalog['trains'][number];
export type Attraction = Catalog['attractions'][number];
export type Evidence = z.infer<typeof evidence>;
export const emptyCatalog = (): Catalog => ({
  cities: [],
  hotels: [],
  attractions: [],
  routes: [],
  places: [],
  journeys: [],
  trains: [],
});
export const querySchema = z.strictObject({
  view: z.enum(['options', 'copy']).optional(),
  businessUnit: z.enum(['website', 'linxi']).optional(),
  version: z.coerce.number().int().nonnegative().max(2147483647).optional(),
  page: z.coerce.number().int().min(1).max(1000000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  keyword: z.string().trim().max(100).optional(),
  status: status.optional(),
  excludeId: id.optional(),
  cityId: id.optional(),
  type: placeType.optional(),
  chargeable: z.enum(['true', 'false']).optional(),
  fromCityId: id.optional(),
  toCityId: id.optional(),
  fromId: id.optional(),
  toId: id.optional(),
  mode: z.enum([...travelMode.options, 'hsr']).optional(),
  linkId: id.optional(),
  day: date.optional(),
  parentId: id.optional(),
  departureFrom: time.optional(),
  departureTo: time.optional(),
  arrivalFrom: time.optional(),
  arrivalTo: time.optional(),
  seat: name.optional(),
  service: service.optional(),
  sort: z.enum(['departure', 'arrival', 'duration', 'price']).optional(),
  order: z.enum(['asc', 'desc']).optional(),
  quality: z.enum(['missing', 'expired', 'pending']).optional(),
  checkedOn: date.optional(),
});
export type CatalogQuery = z.infer<typeof querySchema>;
