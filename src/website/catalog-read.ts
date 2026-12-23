import { randomUUID } from 'node:crypto';
import { BusinessException } from '../common/exceptions/business.exception';
import {
  duration,
  inPeriod,
  minute,
  openingWindows,
  tomorrow,
  runs,
} from './catalog-calendar';
import {
  type Catalog,
  type CatalogQuery,
  type Evidence,
  type Group,
  type Train,
  profiles,
  schemas,
  reject,
  today,
} from './catalog.schema';
import { index, pointId, relations } from './catalog-validation';
import type { WebsiteConfig } from './website.types';

export function missing(): never {
  throw new BusinessException({
    code: 'NOT_FOUND',
    message: '资源记录不存在',
    status: 404,
  });
}
function copyRecord(group: Group, id: string, c: Catalog) {
  const reset = { pending: true };
  if (group === 'journeys') {
    const j = c.journeys.find((v) => v.id === id) ?? missing();
    return {
      id: randomUUID(),
      status: 'enabled',
      mode: j.mode,
      from: j.to,
      to: j.from,
      distanceKm: j.distanceKm,
      evidence: reset,
      estimates: j.estimates?.map((r) => ({
        ...r,
        id: randomUUID(),
        evidence: reset,
      })),
      expenses: j.expenses?.map((r) => ({
        ...r,
        id: randomUUID(),
        evidence: reset,
      })),
    };
  }
  if (group === 'trains') {
    const t = c.trains.find((v) => v.id === id) ?? missing();
    return {
      ...t,
      id: randomUUID(),
      service: 'unknown',
      evidence: reset,
      added: [],
      cancelled: [],
      fares: t.fares?.map((f) => ({
        ...f,
        id: randomUUID(),
        evidence: {
          validFrom: f.evidence?.validFrom,
          validTo: f.evidence?.validTo,
          pending: true,
        },
      })),
    };
  }
  reject('仅支持复制班次或反向路程');
}
function trainFields(
  t: Train,
  q: CatalogQuery,
  stations: Map<string, Catalog['places'][number]>,
) {
  const from = stations.get(t.fromStationId),
    to = stations.get(t.toStationId);
  const operating = q.day ? runs(t, q.day) : undefined;
  if (
    (q.linkId && t.linkId !== q.linkId) ||
    (q.service && q.service !== t.service) ||
    (q.day && !operating) ||
    (q.fromCityId && q.fromCityId !== from?.cityId) ||
    (q.toCityId && q.toCityId !== to?.cityId) ||
    (q.fromId && q.fromId !== t.fromStationId) ||
    (q.toId && q.toId !== t.toStationId) ||
    (q.departureFrom && t.departure < q.departureFrom) ||
    (q.departureTo && t.departure > q.departureTo) ||
    (q.arrivalFrom && t.arrival < q.arrivalFrom) ||
    (q.arrivalTo && t.arrival > q.arrivalTo)
  )
    return;
  const fares =
    t.fares?.filter(
      (f) => f.seat === q.seat && (!q.day || inPeriod(f.evidence, q.day)),
    ) ?? [];
  if (q.seat && !fares.length && q.sort !== 'price') return;
  const price = fares.length === 1 ? fares[0].price : undefined;
  const length = duration(t);
  return {
    durationMinutes: length,
    seatPrice: price,
    operating,
    sortKey:
      q.sort === 'departure'
        ? minute(t.departure)
        : q.sort === 'arrival'
          ? minute(t.arrival)
          : q.sort === 'duration'
            ? length
            : price === undefined
              ? undefined
              : Number(price),
  };
}
function matchesEvidence(source: object, q: CatalogQuery) {
  if (!q.quality && !q.checkedOn) return true;
  const match = (e?: Evidence) =>
    (!q.checkedOn || e?.checkedOn === q.checkedOn) &&
    (!q.quality ||
      (q.quality === 'missing' &&
        (!e?.source || !e.checkedOn || !e.validFrom || !e.validTo)) ||
      (q.quality === 'expired' && !!e?.validTo && e.validTo < today()) ||
      (q.quality === 'pending' && !!e?.pending));
  function visit(v: unknown): boolean {
    if (!v || typeof v !== 'object') return false;
    if ('id' in v && 'evidence' in v && match(v.evidence as Evidence))
      return true;
    return Object.values(v).some(visit);
  }
  return match((source as { evidence?: Evidence }).evidence) || visit(source);
}
type Row = {
  id: string;
  status: string;
  nameZh?: string;
  nameEn?: string;
  number?: string;
  cityId?: string;
  aliases?: string[];
};
type Profile = { id: string; aliases?: string[]; evidence?: Evidence };
export function readCatalog(
  config: WebsiteConfig,
  c: Catalog,
  requested: string,
  q: CatalogQuery,
  id?: string,
): Record<string, unknown> {
  if (!Object.hasOwn(schemas, requested)) reject('未知资源分组');
  const g = requested as Group;
  const version = config.version;
  if (q.view === 'copy') {
    if (!id) reject('请选择复制来源');
    return { version, record: copyRecord(g, id, c) };
  }
  if (q.view === 'options' && id) reject('选项只支持分页查询');
  if (q.sort === 'price' && (!q.seat || !q.day))
    reject('按票价排序须指定席别和乘车日');
  if (
    (q.departureFrom && q.departureTo && q.departureFrom > q.departureTo) ||
    (q.arrivalFrom && q.arrivalTo && q.arrivalFrom > q.arrivalTo)
  )
    reject('到发时段倒置');
  const filters: Record<string, string[]> = {
    cities: [],
    hotels: ['cityId'],
    attractions: ['cityId', 'chargeable', 'day', 'parentId'],
    places: ['cityId', 'type'],
    routes: ['fromCityId', 'toCityId', 'mode'],
    journeys: ['fromCityId', 'toCityId', 'fromId', 'toId', 'mode', 'linkId'],
    trains: [
      'fromCityId',
      'toCityId',
      'fromId',
      'toId',
      'linkId',
      'day',
      'seat',
      'service',
      'sort',
      'order',
      'departureFrom',
      'departureTo',
      'arrivalFrom',
      'arrivalTo',
    ],
  };
  const common = [
    'businessUnit',
    'page',
    'pageSize',
    'version',
    'keyword',
    'status',
    'quality',
    'checkedOn',
    'excludeId',
    'view',
  ];
  for (const key of Object.keys(q))
    if (!common.includes(key) && !filters[g].includes(key))
      reject('当前分组不支持此筛选', { key });
  if (
    q.mode &&
    ((g === 'routes' &&
      !['hsr', 'flight', 'private_vehicle', 'other'].includes(q.mode)) ||
      (g === 'journeys' && q.mode === 'hsr'))
  )
    reject('交通方式与分组不符');
  const profileGroup = Object.hasOwn(profiles, g)
    ? (g as keyof typeof profiles)
    : undefined;
  const rows: Row[] = profileGroup
    ? config[profileGroup]
    : c[g as keyof Pick<Catalog, 'places' | 'journeys' | 'trains'>];
  const extras = index<Profile>(profileGroup ? c[profileGroup] : []);
  const places = index(c.places),
    journeys = index(c.journeys),
    trains = index(c.trains),
    routes = index(config.routes),
    attractions = index(c.attractions);
  const byId = index<Row>([
    ...config.cities,
    ...config.hotels,
    ...config.attractions,
    ...config.routes,
    ...c.places,
    ...c.journeys,
    ...c.trains,
  ]);
  const names = new Map<string, string>();
  for (const a of c.attractions)
    for (const t of [...(a.tickets ?? []), ...(a.experiences ?? [])])
      names.set(t.id, t.name);
  const references: Record<string, string> = {};
  const list = rows.flatMap((row) => {
    const profile = extras.get(row.id);
    if (
      (id && id !== row.id) ||
      row.id === q.excludeId ||
      (q.status && row.status !== q.status) ||
      (q.view === 'options' && row.status !== 'enabled') ||
      (q.cityId && row.cityId !== q.cityId) ||
      (q.parentId && (!('parentId' in row) || row.parentId !== q.parentId)) ||
      (q.type && places.get(row.id)?.type !== q.type) ||
      (q.chargeable !== undefined &&
        (!('chargeable' in row) || String(row.chargeable) !== q.chargeable)) ||
      !matchesEvidence(profile ?? row, q)
    )
      return [];
    const route = routes.get(row.id),
      j = journeys.get(row.id),
      t = trains.get(row.id);
    if (route || j) {
      if (
        (q.fromCityId &&
          q.fromCityId !== (route?.fromCityId ?? j?.from.cityId)) ||
        (q.toCityId && q.toCityId !== (route?.toCityId ?? j?.to.cityId)) ||
        (q.mode && q.mode !== (route ?? j)?.mode) ||
        (j &&
          ((q.fromId && pointId(j.from) !== q.fromId) ||
            (q.toId && pointId(j.to) !== q.toId) ||
            (q.linkId && j.routeId !== q.linkId)))
      )
        return [];
    }
    const rail = t ? trainFields(t, q, places) : undefined;
    if (t && !rail) return [];
    if (
      t &&
      q.view === 'options' &&
      (t.service !== 'normal' ||
        t.evidence?.pending ||
        !t.evidence?.checkedOn ||
        !t.start ||
        !inPeriod(t.evidence, q.day ?? today()) ||
        [t.fromStationId, t.toStationId, t.linkId].some(
          (key) => byId.get(key)?.status !== 'enabled',
        ))
    )
      return [];
    const keyword = q.keyword?.toLowerCase();
    if (
      keyword &&
      ![
        row.number,
        row.nameZh,
        row.nameEn,
        ...(row.aliases ?? []),
        ...(profile?.aliases ?? []),
        route?.mode,
        route && byId.get(route.fromCityId)?.nameZh,
        route && byId.get(route.toCityId)?.nameZh,
        ...(route?.vehicleOptions?.map((v) =>
          v.vehicleType.replace('_seat', '座'),
        ) ?? []),
      ].some((s) => s?.toLowerCase().includes(keyword))
    )
      return [];
    return [{ row, profile, rail, train: t }];
  });
  if (q.sort)
    list.sort((a, b) => {
      const x = a.rail?.sortKey,
        y = b.rail?.sortKey;
      if (x === undefined) return y === undefined ? 0 : 1;
      if (y === undefined) return -1;
      return (x - y) * (q.order === 'desc' ? -1 : 1);
    });
  const offset = id ? 0 : (q.page - 1) * q.pageSize;
  const results = list
    .slice(offset, offset + q.pageSize)
    .map(({ row, profile, rail, train }) => {
      if (q.view === 'options')
        return { id: row.id, value: row.id, label: row.nameZh ?? row.number };
      const warnings: string[] = [];
      const ref = (_: string, key: string) => {
        const target = byId.get(key);
        const name = target?.nameZh ?? target?.number ?? names.get(key);
        if (name) references[key] = name;
        if (target?.status === 'disabled')
          warnings.push('关联记录已停用 ' + name);
      };
      relations(row, row.id, ref);
      relations(profile, row.id, ref);
      const p = places.get(row.id);
      if (
        p &&
        c.places.some(
          (o) =>
            o.id !== p.id &&
            o.cityId === p.cityId &&
            o.type === p.type &&
            (o.nameZh === p.nameZh ||
              o.nameEn.toLowerCase() === p.nameEn.toLowerCase()),
        )
      )
        warnings.push('同城有同类型同名地点，请核对');
      const a = attractions.get(row.id);
      const info: Record<string, unknown> = {};
      if (rail && train) {
        info.linkSource = routes.has(train.linkId) ? 'routes' : 'journeys';
        info.durationMinutes = rail.durationMinutes;
        info.seatPrice = rail.seatPrice;
        info.scheduled = rail.operating;
      }
      if (g === 'attractions' && q.day) {
        const owners: string[] = [];
        let current = config.attractions.find((r) => r.id === row.id);
        while (current) {
          owners.push(current.id);
          const parent = current.parentId;
          current = parent
            ? config.attractions.find((r) => r.id === parent)
            : undefined;
        }
        const hours = (day: string) =>
          owners.flatMap((owner) => {
            const slots = attractions.get(owner)?.openings ?? [];
            const scoped =
              owner === row.id
                ? [
                    undefined,
                    ...new Set(slots.map((o) => o.targetId).filter(Boolean)),
                  ]
                : [undefined];
            return scoped.flatMap((targetId) => {
              const result = openingWindows(
                slots.filter((o) => o.targetId === targetId),
                day,
              );
              return result ? [{ id: owner, targetId, ...result }] : [];
            });
          });
        const scopes = hours(q.day);
        info.hours = scopes;
        const following = a?.sessions?.some((s) => s.nextDay)
          ? hours(tomorrow(q.day))
          : [];
        for (const s of a?.sessions ?? []) {
          if (
            !inPeriod(s.evidence, q.day) ||
            !runs({ start: q.day, end: q.day, weekdays: s.weekdays }, q.day)
          )
            continue;
          const conflicts = (
            ranges: typeof scopes,
            start: number,
            end: number,
          ) =>
            end > start &&
            ranges.some((r) => {
              if (r.targetId && r.targetId !== s.experienceId) return false;
              let cursor = start;
              for (const [l, h] of r.windows)
                if (l <= cursor) cursor = Math.max(cursor, h);
              return cursor < end;
            });
          if (
            conflicts(
              scopes,
              minute(s.start),
              s.nextDay ? 1440 : minute(s.end),
            ) ||
            (s.nextDay && conflicts(following, 0, minute(s.end)))
          )
            warnings.push(s.activity + ' 与开放时间冲突，请核对');
        }
      }
      return { record: row, profile, info, warnings: [...new Set(warnings)] };
    });
  if (id) return { version, item: results[0] ?? missing(), references };
  return {
    version,
    page: q.page,
    pageSize: q.pageSize,
    total: list.length,
    list: results,
    ...(q.view === 'options' ? {} : { references }),
  };
}
