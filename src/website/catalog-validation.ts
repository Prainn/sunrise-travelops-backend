import { validateHours, validateTrains, minute } from './catalog-calendar';
import { reject, type Catalog, type Attraction } from './catalog.schema';
import type { WebsiteConfig, WebsiteAttraction } from './website.types';

export function index<T extends { id: string }>(rows: T[]) {
  return new Map(rows.map((r) => [r.id, r]));
}
export function ordered(...values: (number | undefined)[]) {
  let previous = 0;
  for (const v of values)
    if (v !== undefined) {
      if (previous > v) reject('区间或建议值顺序不正确');
      previous = v;
    }
}
type Endpoint = Catalog['journeys'][number]['from'];
export const pointId = (p: Endpoint) => (p.kind === 'city' ? undefined : p.id);
type Ticket = NonNullable<Attraction['tickets']>[number];
type Linked = { id: string; status: string };
type Check = <T extends Linked>(row: T | undefined) => T;
function checkAttraction(
  a: Attraction,
  owner: WebsiteAttraction,
  attractions: Map<string, WebsiteAttraction>,
  tickets: Map<string, { owner: string; ticket: Ticket }>,
  places: Map<string, Catalog['places'][number]>,
  use: Check,
) {
  function component(id: string) {
    const item = use(attractions.get(id));
    let parent = item.parentId;
    while (parent && parent !== a.id)
      parent = attractions.get(parent)?.parentId ?? null;
    if (item.kind !== 'component' || parent !== a.id)
      reject('只能关联本景点的下属组件');
  }
  function lookup(id: string) {
    const target = tickets.get(id);
    if (!target) reject('引用的票种不存在');
    if (target.owner !== a.id) component(target.owner);
    return target.ticket;
  }
  for (const t of a.tickets ?? []) {
    if (t.componentId) component(t.componentId);
    if (
      (t.pricing === 'fixed') !== (t.amount !== undefined) ||
      (t.pricing === 'percent') !== (t.percent !== undefined) ||
      (t.pricing === 'percent') !== !!t.baseTicketId
    )
      reject('请核对票价、应付比例和基准票种');
    if (t.baseTicketId) {
      const base = lookup(t.baseTicketId);
      if (base.id === t.id || base.pricing === 'percent' || base.bundle)
        reject('基准票种须为独立单项票，不可叠加比例');
    }
    if (t.requirement === 'conditional' && !t.conditions)
      reject('请填写条件必选的适用范围');
    if (t.bundle) {
      if (
        t.bundle.length < 2 ||
        new Set(t.bundle.map((x) => x.ticketId)).size !== t.bundle.length ||
        t.pricing === 'percent'
      )
        reject('套票须有独立定价和至少两种不同的单项票');
      for (const part of t.bundle)
        if (lookup(part.ticketId).bundle) reject('套票不能嵌套');
    }
  }
  for (const p of a.policies ?? []) {
    lookup(p.ticketId);
    for (const c of p.conditions) {
      ordered(c.min, c.max);
      if (c.min === undefined && c.max === undefined && !c.description)
        reject('请填写优惠条件');
    }
  }
  for (const v of a.visits ?? []) {
    ordered(v.minMinutes, v.standardMinutes, v.maxMinutes);
    v.componentIds?.forEach(component);
  }
  const items = index(a.experiences ?? []);
  for (const x of items.values()) {
    if (x.componentId) component(x.componentId);
    for (const key of x.viaPlaceIds ?? []) use(places.get(key));
    if (x.ticketId) lookup(x.ticketId);
    if (
      x.kind === 'hike' &&
      ((x.distanceKm && !x.distanceBasis) ||
        (x.durationMinutes && !x.durationBasis))
    )
      reject('请分别注明徒步里程和时长口径');
  }
  for (const o of a.openings ?? [])
    if (o.targetId && !items.has(o.targetId))
      reject('开放安排引用的体验项目不存在');
  for (const s of a.sessions ?? []) {
    if (s.ticketId) lookup(s.ticketId);
    if (s.experienceId && !items.has(s.experienceId))
      reject('场次引用的体验项目不存在');
    if (s.placeId && use(places.get(s.placeId)).cityId !== owner.cityId)
      reject('场次地点须同城');
  }
  for (const r of [
    a,
    ...(a.tickets ?? []),
    ...(a.sessions ?? []),
    ...items.values(),
  ]) {
    ordered(r.reservation?.latestDays, r.reservation?.earliestDays);
  }
  for (const o of a.observations ?? []) {
    if (
      (o.start && Number(o.start.slice(0, 4)) !== o.year) ||
      (o.end && o.start && o.start > o.end)
    )
      reject('观赏年份或起止日期不正确');
  }
  validateHours(a);
}

// Capture edges by their stable detail owner and field, including ordered references.
// A retained edge to a disabled record is allowed. Moving it to a different row is not.
export function relations(
  value: unknown,
  owner: string,
  edge: (key: string, id: string) => void,
  detail?: (id: string) => void,
) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const row of value) relations(row, owner, edge, detail);
    return;
  }
  const row = value as Record<string, unknown>;
  if (typeof row.id === 'string') {
    owner = row.id;
    detail?.(owner);
  }
  for (const [key, item] of Object.entries(row)) {
    // The reference ticket belongs to the same record, even while it is disabled.
    if (
      key === 'mapId' ||
      key === 'resourceId' ||
      key === 'imageId' ||
      key === 'referenceTicketId'
    )
      continue;
    if (key.endsWith('Id') && typeof item === 'string')
      edge(owner + ':' + key, item);
    else if (key.endsWith('Ids') && Array.isArray(item)) {
      for (const id of item)
        if (typeof id === 'string') edge(owner + ':' + key, id);
    } else if (
      (key === 'from' || key === 'to') &&
      item &&
      typeof item === 'object'
    ) {
      if ('id' in item && typeof item.id === 'string')
        edge(owner + ':' + key, item.id);
      if ('cityId' in item && typeof item.cityId === 'string')
        edge(owner + ':' + key + 'City', item.cityId);
    } else relations(item, owner, edge, detail);
  }
}
export function validateCatalog(
  config: WebsiteConfig,
  c: Catalog,
  old: Catalog,
) {
  const cities = index(config.cities),
    attractions = index(config.attractions),
    hotels = index(config.hotels),
    routes = index(config.routes);
  const places = index(c.places),
    journeys = index(c.journeys);
  const all: Linked[] = [
    ...config.cities,
    ...config.hotels,
    ...config.attractions,
    ...config.routes,
    ...config.skeletons,
    ...config.patterns,
    ...config.templates,
  ];
  const ids = new Set(all.map((r) => r.id));
  const disabled = new Set(
    [...all, ...c.places, ...c.journeys, ...c.trains]
      .filter((r) => r.status === 'disabled')
      .map((r) => r.id),
  );
  // A ticket belonging to a disabled component also cannot be selected anew.
  for (const a of c.attractions)
    if (disabled.has(a.id)) for (const t of a.tickets ?? []) disabled.add(t.id);
  const retained = new Set<string>();
  relations(old, '', (key, id) => retained.add(key + '/' + id));
  const tickets = new Map<string, { owner: string; ticket: Ticket }>();
  for (const a of c.attractions)
    for (const t of a.tickets ?? [])
      tickets.set(t.id, { owner: a.id, ticket: t });
  const use: Check = (row) => {
    if (!row) reject('引用的资源不存在或仍被使用');
    return row;
  };
  for (const [group, records] of Object.entries(c)) {
    for (const r of records) {
      let profileRoot = !['places', 'journeys', 'trains'].includes(group);
      relations(
        r,
        r.id,
        (key, id) => {
          if (disabled.has(id) && !retained.has(key + '/' + id))
            reject('不能新增对停用资源的引用', { id });
        },
        (id) => {
          if (profileRoot) {
            profileRoot = false;
            // Profiles share the base ID. Nested rows still require their own unique ID.
            return;
          }
          if (ids.has(id)) reject('资源或明细 ID 重复', { id });
          ids.add(id);
        },
      );
    }
  }
  for (const p of places.values()) {
    use(cities.get(p.cityId));
    const seen = new Set([p.id]);
    let parent = p.parentId;
    while (parent) {
      if (seen.has(parent)) reject('上级地点不能成环');
      seen.add(parent);
      const next = use(places.get(parent));
      if (next.cityId !== p.cityId) reject('上级地点必须同城');
      parent = next.parentId;
    }
    if (
      p.attractionId &&
      use(attractions.get(p.attractionId)).cityId !== p.cityId
    )
      reject('关联景点须同城');
    if ((p.gateDirection || p.recommended !== undefined) && !p.attractionId)
      reject('请先关联景点');
  }
  for (const j of journeys.values()) {
    for (const point of [j.from, j.to]) {
      use(cities.get(point.cityId));
      if (point.kind === 'city') continue;
      const target =
        point.kind === 'place'
          ? use(places.get(point.id))
          : point.kind === 'hotel'
            ? use(hotels.get(point.id))
            : use(attractions.get(point.id));
      if (target.cityId !== point.cityId) reject('路程端点与城市不匹配');
    }
    if (pointId(j.from) && pointId(j.from) === pointId(j.to))
      reject('起终点不能是同一具体对象');
    if (j.routeId) {
      const route = use(routes.get(j.routeId));
      if (route.fromCityId !== j.from.cityId || route.toCityId !== j.to.cityId)
        reject('标准段方向或城市不符');
    }
    for (const e of j.estimates ?? []) ordered(e.minMinutes, e.maxMinutes);
    for (const e of j.expenses ?? []) {
      if (
        (e.amount !== undefined &&
          (e.min !== undefined || e.max !== undefined)) ||
        !!e.min !== !!e.max
      )
        reject('参考费用请填固定价或完整区间');
      if (e.min && e.max) ordered(Number(e.min), Number(e.max));
    }
    for (const s of j.stops ?? []) {
      if (s.placeId) use(places.get(s.placeId));
      else if (!s.label) reject('请填写站点或名称');
    }
    if (
      j.transit?.first &&
      j.transit.last &&
      !j.transit.nextDay &&
      minute(j.transit.first) > minute(j.transit.last)
    )
      reject('请核对末班次日标记');
  }
  const station = (id: string) => {
    const p = use(places.get(id));
    if (p.type !== 'station') reject('请选择火车站地点');
    return p;
  };
  for (const t of c.trains) {
    const route = routes.get(t.linkId),
      journey = journeys.get(t.linkId);
    const from = station(t.fromStationId),
      to = station(t.toStationId);
    if (from.id === to.id) reject('上下车站不能相同');
    if (route) {
      if (
        route.mode !== 'hsr' ||
        route.fromCityId !== from.cityId ||
        route.toCityId !== to.cityId
      )
        reject('请选择同向高铁标准段');
    } else if (
      !journey ||
      journey.mode !== 'rail' ||
      journey.from.cityId !== from.cityId ||
      journey.to.cityId !== to.cityId ||
      (pointId(journey.from) && pointId(journey.from) !== from.id) ||
      (pointId(journey.to) && pointId(journey.to) !== to.id)
    )
      reject('请选择站对一致的铁路参考路程');
    if (t.originId) station(t.originId);
    if (t.terminalId) station(t.terminalId);
    t.viaIds?.forEach(station);
  }
  validateTrains(c.trains);
  for (const v of c.cities) {
    use(cities.get(v.id));
    ordered(v.minDays, v.recommendedDays, v.maxDays);
    for (const id of v.areaIds ?? [])
      if (use(places.get(id)).cityId !== v.id) reject('主要游览区域须同城');
    for (const r of v.arrivals ?? []) {
      const hub = use(places.get(r.hubId));
      if (!['airport', 'station', 'bus_station', 'pier'].includes(hub.type))
        reject('请选择抵达枢纽');
      if (r.journeyId) {
        const j = use(journeys.get(r.journeyId));
        if (
          j.from.cityId !== hub.cityId ||
          j.to.cityId !== v.id ||
          (pointId(j.from) && pointId(j.from) !== r.hubId)
        )
          reject('抵达建议的路程与枢纽或目的地不符');
      }
    }
  }
  for (const v of [...c.hotels, ...c.attractions]) {
    const owner = use(hotels.get(v.id) ?? attractions.get(v.id));
    if (v.areaId) {
      const area = use(places.get(v.areaId));
      if (
        area.cityId !== owner.cityId ||
        !['area', 'center', 'town', 'village'].includes(area.type)
      )
        reject('请选择同城片区');
    }
  }
  for (const h of c.hotels) {
    const hotel = use(hotels.get(h.id));
    if (h.dropOffId && use(places.get(h.dropOffId)).cityId !== hotel.cityId)
      reject('下车点须同城');
  }
  for (const a of c.attractions)
    checkAttraction(
      a,
      use(attractions.get(a.id)),
      attractions,
      tickets,
      places,
      use,
    );
  for (const r of c.routes) use(routes.get(r.id));
}
