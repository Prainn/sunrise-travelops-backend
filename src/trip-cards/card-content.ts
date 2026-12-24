import { EntityManager } from 'typeorm';
import { MediaConfig } from '../media/media.config';
import { quotedHotelDays } from '../website/website-nightly-pricing';
import { websiteDayDate } from '../website/website-service-dates';
import type { WebsiteConfig, WebsiteItinerary } from '../website/website.types';
import { CardContent, CardEvent, CardDay } from './card.dto';
import { BusinessException } from '../common/exceptions/business.exception';

export type Images = Record<string, string>;
export interface Draft {
  content: CardContent;
  images: Images;
  // Only card-specific uploads are tracked here. Resource images stay in trip_card_images.
  cityUploads?: Record<string, string>;
  visitUploads?: Record<string, string>;
  // Manually created cards have no website_items rows to resolve the event IDs.
  visitAttractionIds?: Record<string, string>;
}
export interface Publication extends Draft {
  english: CardContent;
}
export function invalid(
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new BusinessException({
    code: 'VALIDATION_ERROR',
    message,
    status: 400,
    details,
  });
}
export function normalized(name: string) {
  return name.trim().toLowerCase().split(/\s+/u).join(' ');
}
export async function photoUrls(
  m: EntityManager,
  media: MediaConfig,
  ids: string[],
) {
  const photos: Images = {};
  if (!ids.length || !media.configuredEnvironment) return photos;
  const rows = await m.query<{ id: string; object_key: string }[]>(
    `SELECT r.id,r.object_key FROM trip_card_images p JOIN oss_resources r ON p.asset_id=r.id WHERE r.id=ANY($1::uuid[]) AND r.environment=$2 AND r.state='ready'`,
    [ids, media.environment],
  );
  for (const r of rows) {
    const url = media.url(r.object_key);
    if (url) photos[r.id] = url;
  }
  return photos;
}
export async function fromPlan(
  m: EntityManager,
  media: MediaConfig,
  plan: WebsiteItinerary,
  original: WebsiteConfig,
  current: WebsiteConfig,
): Promise<Draft> {
  const hotels = new Map(
    [...original.hotels, ...current.hotels].map((h) => [h.id, h]),
  );
  const visits = new Map(
    [...original.attractions, ...current.attractions].map((a) => [a.id, a]),
  );
  const cities = new Map(original.cities.map((c) => [c.id, c]));
  const photos = new Map(current.cities.map((c) => [c.id, c.imageId]));
  const days = quotedHotelDays(plan.days, plan.hotelPricingMode);
  const hotelRef = (h: (typeof days)[number]['hotels'][number]) =>
    h.resourceId || hotels.get(h.configHotelId ?? '')?.resourceId;
  const hotelIds = days.flatMap((d) => d.hotels.map(hotelRef)).filter(Boolean);
  const visitIds = days
    .flatMap((d) =>
      d.items.map((i) => visits.get(i.attractionId ?? '')?.resourceId),
    )
    .filter(Boolean);
  const lookup = await resourceAddresses(m, hotelIds, visitIds);
  const assets: Images = {};
  const route = new Set<string>();
  const content: CardContent = {
    title: '',
    summary: '',
    guests: [],
    help: '',
    contact: '',
    emergency: '',
    cities: [],
    days: days.map((d) => {
      const cityIds = [
        d.departCityId,
        ...(d.viaCityIds ?? []),
        d.endCityId,
        ...(d.overnightCityId ? [d.overnightCityId] : []),
      ].filter((id, i, all) => id !== all[i - 1]);
      for (const id of cityIds) route.add(id);
      const events: CardEvent[] = [];
      const add = (
        kind: string,
        id: string,
        name: string,
        feeState: string,
        detail = '',
        address = '',
        airport = '',
      ) =>
        events.push({
          id,
          kind,
          name,
          detail,
          address,
          time: '',
          number: '',
          feeState,
          airport,
        });
      for (const l of d.legs)
        add(
          'transport',
          l.id,
          l.nameZh ||
            [
              cities.get(l.fromCityId)?.nameZh,
              cities.get(l.toCityId)?.nameZh,
            ].join(' → '),
          l.feeState,
          { hsr: '高铁', private_vehicle: '专车', flight: '飞机', other: '' }[
            l.mode
          ],
          '',
          l.isAirportPickup
            ? l.isAirportDropoff
              ? 'both'
              : 'pickup'
            : l.isAirportDropoff
              ? 'dropoff'
              : '',
        );
      for (const i of d.items.filter((i) => i.appears)) {
        const a = visits.get(i.attractionId ?? '');
        if (a?.imageId) assets[i.id] = a.imageId;
        add(
          'visit',
          i.id,
          i.nameZh || a?.nameZh || '',
          i.feeState,
          i.descriptionZh,
          lookup.get('visit' + a?.resourceId) || a?.address || '',
        );
      }
      for (const b of d.meals)
        add(
          'meal',
          b.id,
          { breakfast: '早餐', lunch: '午餐', dinner: '晚餐' }[b.slot],
          b.feeState,
          b.restaurantZh,
        );
      for (const s of d.services.filter((s) => s.appears))
        add('service', s.id, s.nameZh, s.feeState);
      const order = new Map(d.eventOrder?.map((id, i) => [id, i]));
      events.sort(
        (a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity),
      );
      const day: CardDay = {
        id: d.id,
        cityIds,
        date: websiteDayDate(plan, d.dayNumber),
        meetingTime: '',
        meetingPoint: '',
        highlight: '',
        tips: '',
        forecasts: [],
        events,
        lodging: d.hotels.length ? 'arranged' : 'none',
        hotels: d.hotels.map((h) => {
          const ref = hotels.get(h.configHotelId ?? '');
          return {
            id: h.id,
            name: h.nameZh || ref?.nameZh || '',
            address: lookup.get('hotel' + hotelRef(h)) || ref?.address || '',
            choice: d.hotels.length === 1 ? 'stay' : 'candidate',
            guestIds: [],
          };
        }),
      };
      return day;
    }),
  };
  content.cities = [...route].map((id) => {
    const asset = photos.get(id);
    if (asset) assets[id] = asset;
    return {
      id,
      name: cities.get(id)?.nameZh ?? '',
      intro: '',
      seasonal: '',
      outfit: '',
    };
  });
  content.title =
    content.cities
      .map((c) => c.name)
      .join(' · ')
      .slice(0, 290) + '之旅';
  return withCardPhotos(m, media, content, assets);
}

export async function resourceAddresses(
  m: EntityManager,
  hotelIds: (string | null | undefined)[],
  visitIds: (string | null | undefined)[],
) {
  const addresses = await m.query<
    { id: string; kind: string; address: string }[]
  >(
    `SELECT id,'hotel' AS kind,address FROM resource_hotels WHERE id=ANY($1::uuid[]) AND deleted_at IS NULL
UNION ALL SELECT id,'visit',address FROM resource_attractions WHERE id=ANY($2::uuid[]) AND deleted_at IS NULL`,
    [hotelIds, visitIds],
  );
  return new Map(addresses.map((a) => [a.kind + a.id, a.address?.trim()]));
}

export async function withCardPhotos(
  m: EntityManager,
  media: MediaConfig,
  content: CardContent,
  assets: Images,
): Promise<Draft> {
  const urls = await photoUrls(m, media, Object.values(assets));
  const images: Images = {};
  for (const [id, asset] of Object.entries(assets))
    if (urls[asset]) images[id] = urls[asset];
  return { content, images };
}

export function visitIds(content: CardContent) {
  return new Set(
    content.days.flatMap((day) =>
      day.events
        .filter((event) => event.kind === 'visit')
        .map((event) => event.id),
    ),
  );
}

export function replaceContent(draft: Draft, content: CardContent) {
  validateStructure(content, draft.content);
  const visits = visitIds(content);
  const cities = new Set(content.cities.map((city) => city.id));
  for (const key of Object.keys(draft.images))
    if (!cities.has(key) && !visits.has(key)) delete draft.images[key];
  for (const map of [draft.visitUploads, draft.visitAttractionIds]) {
    if (map)
      for (const key of Object.keys(map)) if (!visits.has(key)) delete map[key];
  }
  draft.content = content;
}

async function visitSources(
  m: EntityManager,
  draft: Draft,
  itineraryId: string | null,
) {
  if (!itineraryId) return draft.visitAttractionIds ?? {};
  const rows = await m.query<{ id: string; attraction_id: string }[]>(
    'SELECT i.id,i.attraction_id FROM website_items i JOIN website_days d ON d.id=i.day_id WHERE d.itinerary_id=$1 AND i.appears AND i.attraction_id IS NOT NULL',
    [itineraryId],
  );
  return Object.fromEntries(rows.map((row) => [row.id, row.attraction_id]));
}

export async function refreshCardPhotos(
  m: EntityManager,
  media: MediaConfig,
  draft: Draft,
  config: WebsiteConfig,
  kind: 'city' | 'visit',
  itineraryId: string | null,
  resetId?: string,
) {
  const uploads = kind === 'city' ? draft.cityUploads : draft.visitUploads;
  const targets =
    kind === 'city'
      ? draft.content.cities.map((city) => city.id)
      : [...visitIds(draft.content)];
  const sources =
    kind === 'visit' ? await visitSources(m, draft, itineraryId) : null;
  const resources = new Map(
    (kind === 'city' ? config.cities : config.attractions)
      .filter((item) => item.status === 'enabled')
      .map((item) => [item.id, item.imageId]),
  );
  const assets = new Map<string, string | null | undefined>();
  for (const id of targets) {
    if (resetId ? id !== resetId : uploads?.[id]) continue;
    assets.set(id, resources.get(sources ? sources[id] : id));
  }
  const ids = [...assets.values()].flatMap((asset) => asset || []);
  const urls = await photoUrls(m, media, ids);
  let count = 0;
  for (const [id, asset] of assets) {
    const url = asset && urls[asset];
    if (resetId) {
      if (asset && !url) invalid('资源库图片暂不可用，请稍后重试');
      delete uploads?.[id];
      if (!url) delete draft.images[id];
    } else if (!url || url === draft.images[id]) continue;
    if (url) draft.images[id] = url;
    count++;
  }
  return count;
}

export function validateStructure(next: CardContent, old: CardContent) {
  if (
    next.days.length !== old.days.length ||
    next.cities.length !== old.cities.length ||
    next.cities.some(
      (c, i) => c.id !== old.cities[i].id || c.name !== old.cities[i].name,
    )
  )
    invalid('请保留原行程的城市和服务日');
  const eventIds = new Set(next.cities.map((city) => city.id));
  let previous = '';
  next.days.forEach((d, i) => {
    for (const event of d.events) {
      if (eventIds.has(event.id))
        invalid('第' + (i + 1) + '天的行程安排编号重复');
      eventIds.add(event.id);
    }
    const before = old.days[i];
    if (
      d.id !== before.id ||
      d.cityIds.join() !== before.cityIds.join() ||
      d.forecasts.some((f) => !d.cityIds.includes(f.cityId))
    )
      invalid('请核对第' + (i + 1) + '天的城市及预报');
    if (d.date) {
      if (d.date <= previous) invalid('服务日期须依次递增');
      previous = d.date;
    }
  });
}
export function issues(c: CardContent) {
  const errors: {
    field: string;
    message: string;
    dayNumber?: number;
    date?: string | null;
  }[] = [];
  if (!c.title.trim())
    errors.push({ field: 'title', message: '请填写行程标题' });
  if (!c.summary.trim())
    errors.push({ field: 'summary', message: '请补全行程简介' });
  if (!c.guests.length)
    errors.push({ field: 'guests', message: '请至少登记一个核验姓名' });
  const names = new Set<string>();
  c.guests.forEach((g, i) => {
    const n = normalized(g.name);
    if (!n || names.has(n))
      errors.push({
        field: 'guests.' + i + '.name',
        message: '姓名不能为空或重复',
      });
    names.add(n);
  });
  c.cities.forEach((city, i) => {
    if (!city.name.trim() || !city.intro.trim())
      errors.push({
        field: 'cities.' + i + '.intro',
        message: '请补全城市介绍',
      });
  });
  c.days.forEach((d, i) => {
    const add = (field: string, message: string) =>
      errors.push({
        field: 'days.' + i + '.' + field,
        message,
        dayNumber: i + 1,
        date: d.date,
      });
    if (!d.date) add('date', '请补齐服务日期');
    if (!d.highlight.trim() && !d.events.length && d.lodging !== 'arranged')
      add('highlight', '请补充当天安排');
    d.events.forEach((e, j) => {
      if (!e.name.trim()) add('events.' + j + '.name', '请补充项目名称');
    });
    if (d.lodging !== 'arranged') return;
    const stays = d.hotels.filter((h) => h.choice === 'stay');
    if (!stays.length) add('hotels', '请确认当晚入住酒店');
    d.hotels.forEach((h, j) => {
      if (h.choice !== 'stay') return;
      if (!/\p{Script=Han}/u.test(h.name))
        add('hotels.' + j + '.name', '请补充中文酒店名');
      if (
        !/\p{Script=Han}/u.test(h.address) ||
        c.cities.some((city) => city.name === h.address.trim())
      )
        add('hotels.' + j + '.address', '请补充酒店详细中文地址');
    });
    if (
      stays.length > 1 &&
      (stays.some(
        (h) =>
          !h.guestIds.length ||
          h.guestIds.some((id) => !c.guests.some((g) => g.id === id)),
      ) ||
        c.guests.some(
          (g) => stays.filter((h) => h.guestIds.includes(g.id)).length !== 1,
        ))
    )
      add('hotels', '请为每位客人分配唯一一家实际入住酒店');
  });
  return errors;
}
// Reduce both languages to a single traveller's itinerary before leaving the server.
export function personal(c: CardContent, guestId: string) {
  return {
    title: c.title,
    summary: c.summary,
    help: c.help,
    contact: c.contact,
    emergency: c.emergency,
    cities: c.cities,
    days: c.days.map((d) => {
      const stays =
        d.lodging === 'arranged'
          ? d.hotels.filter((h) => h.choice === 'stay')
          : [];
      const hotel =
        stays.length === 1
          ? stays[0]
          : stays.find((h) => h.guestIds.includes(guestId));
      return {
        date: d.date,
        cityIds: d.cityIds,
        meetingTime: d.meetingTime,
        meetingPoint: d.meetingPoint,
        highlight: d.highlight,
        tips: d.tips,
        lodging: d.lodging,
        events: d.events,
        forecasts: d.forecasts,
        hotel: hotel ? { name: hotel.name, address: hotel.address } : null,
      };
    }),
  };
}
