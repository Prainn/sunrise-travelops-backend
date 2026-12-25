import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import type { MediaConfig } from '../media/media.config';
import type { WebsiteConfig } from '../website/website.types';
import { addDays } from '../tours/tour-rules';
import type { CardCity, CardDay, ManualCard } from './card.dto';
import {
  invalid,
  resourceAddresses,
  withCardPhotos,
  type Images,
} from './card-content';

export async function cardCoordinators(m: EntityManager) {
  const rows = await m.query<
    { id: string; name: string; canOperate: boolean }[]
  >(`SELECT DISTINCT u.id,u.nickname AS name,
      i.coordinator_duty IN ('operation','both') AS "canOperate" FROM users u
    JOIN user_identities i ON i.user_id=u.id JOIN identity_roles ir ON ir.identity_id=i.id JOIN roles r ON r.id=ir.role_id
    WHERE u.deleted_at IS NULL AND u.status='enabled' AND i.scope='website'
      AND r.code='COORDINATOR' AND r.is_enabled=true ORDER BY name,id`);
  const coordinators = rows.map(({ id, name }) => ({ id, name }));
  const operators = rows
    .filter((row) => row.canOperate)
    .map(({ id, name }) => ({ id, name }));
  return { coordinators, operators };
}

export async function validateCardAssignment(
  m: EntityManager,
  input: Pick<ManualCard, 'ownerId' | 'operatorId'>,
  current?: { ownerId: string; operatorId: string | null },
) {
  if (!input.operatorId) invalid('请选择操作计调');
  const ownerChanged = input.ownerId !== current?.ownerId;
  const operatorChanged = input.operatorId !== current?.operatorId;
  if (!ownerChanged && !operatorChanged) return;
  const { coordinators, operators } = await cardCoordinators(m);
  if (ownerChanged && !coordinators.some((item) => item.id === input.ownerId))
    invalid('请选择有效的独立站收客计调');
  if (
    operatorChanged &&
    !operators.some((item) => item.id === input.operatorId)
  )
    invalid('请选择有效的独立站操作计调');
}

// Preserve gaps between service dates, including days without a date.
export function shiftManualDates(days: CardDay[], start: string | null) {
  const first = days[0].date;
  if (first === start) return;
  if (!first || !start) invalid('请在编辑卡片中补齐或清空服务日期');
  const offset = (Date.parse(start) - Date.parse(first)) / 86_400_000;
  for (const day of days) {
    if (!day.date) continue;
    const date = addDays(day.date, offset);
    if (date.startsWith('+')) invalid('行程结束日期超出范围');
    day.date = date;
  }
}

export async function fromManual(
  m: EntityManager,
  media: MediaConfig,
  input: ManualCard,
  config: WebsiteConfig,
) {
  const cities = new Map(
    config.cities.filter((c) => c.status === 'enabled').map((c) => [c.id, c]),
  );
  const hotels = new Map(
    config.hotels.filter((h) => h.status === 'enabled').map((h) => [h.id, h]),
  );
  const visits = new Map(
    config.attractions
      .filter((a) => a.status === 'enabled')
      .map((a) => [a.id, a]),
  );
  const addresses = await resourceAddresses(
    m,
    input.days
      .flatMap((d) => (d.hotelId ? [hotels.get(d.hotelId)?.resourceId] : []))
      .filter(Boolean),
    input.days
      .flatMap((d) => d.attractionIds.map((id) => visits.get(id)?.resourceId))
      .filter(Boolean),
  );
  const assets: Images = {};
  const visitAttractionIds: Record<string, string> = {};
  const custom = new Map<string, string>();
  const route = new Map<string, CardCity>();
  const days = input.days.map((day, index): CardDay => {
    const cityIds = day.cities.map((item) => {
      const city = item.id === null ? undefined : cities.get(item.id);
      if (item.id !== null && !city) invalid('城市已停用或不存在，请重新选择');
      const name = city?.nameZh ?? item.name.trim();
      if (!name) invalid('请填写城市名称');
      const id = city?.id ?? custom.get(name) ?? randomUUID();
      if (!city) custom.set(name, id);
      if (city?.imageId) assets[id] = city.imageId;
      route.set(id, { id, name, intro: '', seasonal: '', outfit: '' });
      return id;
    });
    const hotel = day.hotelId ? hotels.get(day.hotelId) : undefined;
    if (day.hotelId && (!hotel || !cityIds.includes(hotel.cityId)))
      invalid('请重新选择当日城市下的酒店');
    const date = addDays(input.startDate, index);
    if (date.startsWith('+')) invalid('行程结束日期超出范围');
    return {
      id: randomUUID(),
      date,
      cityIds,
      meetingTime: '',
      meetingPoint: '',
      highlight: '',
      tips: '',
      forecasts: [],
      lodging: hotel ? 'arranged' : 'none',
      hotels: hotel
        ? [
            {
              id: randomUUID(),
              name: hotel.nameZh,
              address:
                addresses.get('hotel' + hotel.resourceId) ||
                hotel.address ||
                '',
              choice: 'stay',
              guestIds: [],
            },
          ]
        : [],
      events: day.attractionIds.map((visitId) => {
        const visit = visits.get(visitId);
        if (!visit || !cityIds.includes(visit.cityId))
          invalid('请重新选择当日城市下的景点');
        const id = randomUUID();
        visitAttractionIds[id] = visitId;
        if (visit.imageId) assets[id] = visit.imageId;
        return {
          id,
          kind: 'visit',
          name: visit.nameZh,
          detail: visit.descriptionZh,
          address:
            addresses.get('visit' + visit.resourceId) || visit.address || '',
          time: '',
          number: '',
          feeState: 'UNKNOWN',
          airport: '',
        };
      }),
    };
  });
  if (route.size > 1000) invalid('行程城市超过上限');
  const draft = await withCardPhotos(
    m,
    media,
    {
      title: input.title.trim(),
      summary: '',
      guests: [],
      help: '',
      contact: '',
      emergency: '',
      cities: [...route.values()],
      days,
    },
    assets,
  );
  return { ...draft, visitAttractionIds };
}
