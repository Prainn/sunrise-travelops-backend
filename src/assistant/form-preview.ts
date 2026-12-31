import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { plainToInstance } from 'class-transformer';
import { validateSync, type ValidationError } from 'class-validator';
import { z } from 'zod';
import type { EntityManager } from 'typeorm';
import { BusinessException } from '../common/exceptions/business.exception';
import {
  WebsiteCreateInquiryDto,
  WebsiteCreateItineraryDto,
} from '../website/website.dto';
import type { WebsiteInquiry, WebsiteConfig } from '../website/website.types';
import type { WebsiteService } from '../website/website.service';
import { sameServiceDates } from '../website/website-service-dates';
import { arrangeEvents } from './form-arrangements';
import type { User } from './shared';
export const label = z.string().trim().max(150),
  fee = z
    .enum([
      'INCLUDED',
      'EXCLUDED',
      'OPTIONAL',
      'SELF_PAY',
      'RECOMMENDED',
      'UNKNOWN',
    ])
    .default('UNKNOWN');
const order = z.int().min(0).max(1000).optional();
const hotelTier = z.enum(['A', 'B', 'C', 'D']);
export const activity = z.strictObject({
  name: label.min(1),
  order,
  fee,
  show: z.boolean().default(false),
  description: z.string().max(2000).default(''),
  manual: z.boolean().default(false),
});
export const formDay = z.strictObject({
  number: z.int().positive().max(365),
  depart: label.default(''),
  via: z.array(label).default([]),
  end: label.default(''),
  overnight: label.default(''),
  noStay: z.boolean().optional(),
  visits: z
    .array(activity.extend({ refId: z.string().uuid().optional() }))
    .default([]),
  transport: z
    .array(
      z.strictObject({
        name: label,
        order,
        from: label.default(''),
        to: label.default(''),
        mode: z.enum(['hsr', 'private_vehicle', 'flight', 'other']),
        fee,
        pickup: z.boolean().default(false),
        dropoff: z.boolean().default(false),
      }),
    )
    .default([]),
  meals: z
    .array(
      z.strictObject({
        slot: z.enum(['breakfast', 'lunch', 'dinner']),
        name: label,
        fee,
      }),
    )
    .default([]),
  hotels: z
    .array(
      z.strictObject({
        name: label.default(''),
        tier: hotelTier.optional(),
        refId: z.string().uuid().optional(),
        room: label.default(''),
        breakfast: z.boolean().optional(),
      }),
    )
    .default([]),
  services: z.array(activity).default([]),
  guide: label.default(''),
  internal: z.string().max(200).default(''),
});
export const fields = z.strictObject({
  originalMessage: z.string().trim().max(20000).optional(),
  contactChannel: z.string().trim().max(100).optional(),
  acquisitionSource: z.string().trim().max(2048).optional(),
  destinations: z.array(label.min(1)).max(365).optional(),
  customerName: label.optional(),
  contactInfo: z.string().max(500).optional(),
  country: label.optional(),
  requirements: z.string().max(20000).optional(),
  plannedDays: z.int().positive().max(365).nullable().optional(),
  startDate: z.iso.date().nullable().optional(),
  serviceDates: z.array(z.iso.date()).min(1).max(365).nullable().optional(),
  pax: z.int().positive().max(10000).nullable().optional(),
  title: label.optional(),
  days: z.array(formDay).max(365).optional(),
});
export type Fields = z.infer<typeof fields>;

function applyManualEdits<T extends object>(original: T, typed: T, result: T) {
  const combined = { ...result };
  const keys = Object.keys({ ...original, ...typed }) as (keyof T)[];
  for (const key of keys) {
    if (isDeepStrictEqual(original[key], typed[key])) continue;
    if (Object.hasOwn(typed, key)) combined[key] = typed[key];
    else delete combined[key];
  }
  return combined;
}

// The extraction starts from the typed day. Existing rows keep their place
// and new rows are appended. Preserve manual list edits on structural conflicts.
function manualRows<T extends object>(before: T[], typed: T[], proposed: T[]) {
  if (isDeepStrictEqual(before, typed)) return proposed;
  if (typed.length !== before.length || proposed.length < typed.length)
    return typed;
  return proposed.map((row, index) => {
    if (index >= typed.length) return row;
    return applyManualEdits(before[index], typed[index], row);
  });
}

// The UI sends complete edited days. When it sends a note in the same request,
// prefer the actual manual edits, not the stale values of unrelated fields.
export function mergeManualDays(
  before: Fields,
  proposed: Fields,
  patch: Fields,
) {
  const days = patch.days?.map((manual) => {
    const old = before.days?.find((d) => d.number === manual.number);
    const next = proposed.days?.find((d) => d.number === manual.number);
    if (!old || !next) return manual;
    const merged = applyManualEdits(old, manual, next);
    merged.transport = manualRows(
      old.transport,
      manual.transport,
      next.transport,
    );
    merged.visits = manualRows(old.visits, manual.visits, next.visits);
    merged.services = manualRows(old.services, manual.services, next.services);
    merged.meals = manualRows(old.meals, manual.meals, next.meals);
    merged.hotels = manualRows(old.hotels, manual.hotels, next.hotels);
    return merged;
  });
  return { ...patch, ...(days && { days }) };
}
export function merge(a: Fields, b: Fields) {
  const days = new Map((a.days ?? []).map((d) => [d.number, d]));
  for (const d of b.days ?? []) days.set(d.number, d);
  return {
    ...a,
    ...b,
    days: [...days.values()].sort((x, y) => x.number - y.number),
  };
}
function errors(list: ValidationError[], prefix = ''): string[] {
  return list.flatMap((e) => [
    ...(e.constraints ? [prefix + e.property + ' 格式不符'] : []),
    ...errors(e.children ?? [], prefix + e.property + '.'),
  ]);
}
function problems(o: object) {
  return errors(
    validateSync(o, { whitelist: true, forbidNonWhitelisted: true }),
  );
}
export async function preview(
  m: EntityManager,
  site: WebsiteService,
  u: User,
  f: Fields,
  config: WebsiteConfig,
  {
    existing,
    ownerId,
    owner,
  }: { existing?: WebsiteInquiry; ownerId: string; owner: string },
  catalog: Awaited<ReturnType<WebsiteService['snapshot']>>['catalog'],
  {
    changes: notices,
    tier,
    questions,
  }: {
    changes: string[];
    tier?: z.infer<typeof hotelTier>;
    questions: string[];
  },
) {
  const issues: string[] = [],
    changes = [...notices];
  const aliases = new Map(
    [...catalog.cities, ...catalog.attractions, ...catalog.hotels].map((r) => [
      r.id,
      r.aliases,
    ]),
  );
  const unknownFees: number[] = [];
  const differences: {
    day: number;
    index: number;
    name: string;
    before: string;
    after: string;
  }[] = [];
  const locations: {
    message: string;
    field: string;
    day?: number;
    index?: number;
  }[] = [];
  function issue(message: string, field: string, day?: number, index?: number) {
    issues.push(message);
    locations.push({ message, field, day, index });
  }

  let inquiry: WebsiteCreateInquiryDto;
  const dates = f.serviceDates?.slice().sort() ?? null;
  if (!existing && (f.customerName?.length ?? 0) > 100)
    issue('客户称呼不能超过 100 个字', 'customerName');
  if (existing) {
    const {
      countryItemId,
      customerName,
      requirements,
      plannedDays,
      serviceDates,
      startDate,
      pax,
      destinations,
    } = existing;
    inquiry = plainToInstance(WebsiteCreateInquiryDto, {
      countryItemId,
      customerName,
      requirements,
      plannedDays,
      serviceDates,
      startDate,
      pax,
      destinations,
      ownerId,
    });
    if (
      (f.startDate && f.startDate !== startDate) ||
      (dates && !sameServiceDates(dates, serviceDates)) ||
      (f.plannedDays && f.plannedDays !== plannedDays)
    )
      issues.push('服务日期或天数与已有询盘冲突，请先处理');
  } else {
    const countries = await m.query<{ id: string; name: string }[]>(
      `SELECT i.id,i.name FROM system_business_dictionary_items i JOIN system_business_dictionary_types t ON t.id=i.type_id
       WHERE t.code='country-region' AND i.status='enabled' AND i.deleted_at IS NULL AND t.deleted_at IS NULL
         AND lower($1) IN (lower(i.name),lower(i.english_name),lower(i.code))`,
      [f.country || null],
    );
    if (countries.length === 1) {
      f.country = countries[0].name;
    } else issue('请从列表中选择客户所在的国家或地区', 'country');
    if (!f.customerName) issue('请填写客户称呼', 'customerName');
    if (!f.requirements && !f.originalMessage)
      issue('请填写客户原话或需求摘要', 'requirements');
    if (!dates && !f.plannedDays) issue('请确认服务天数', 'plannedDays');
    if (dates && f.plannedDays && dates.length !== f.plannedDays)
      issue('自选服务日期与天数不一致，请核对并重新选日期', 'startDate');
    if (dates && dates.length !== new Set(dates).size)
      issue('自选服务日期重复，请重新选择', 'startDate');
    inquiry = plainToInstance(WebsiteCreateInquiryDto, {
      businessUnit: 'website',
      ownerId,
      countryItemId: countries[0]?.id,
      customerName: f.customerName,
      contactInfo: f.contactInfo ?? '',
      requirements:
        f.originalMessage ||
        (f.requirements ? '【计调整理】' + f.requirements : ''),
      internalRemark: f.originalMessage ? (f.requirements ?? '') : '',
      contactChannel: f.contactChannel ?? '',
      acquisitionSource: f.acquisitionSource ?? '',
      startDate: dates?.[0] ?? f.startDate ?? null,
      serviceDates: dates,
      plannedDays: dates?.length ?? f.plannedDays,
      pax: f.pax ?? null,
    });
    if (!issues.length) issues.push(...problems(inquiry));
  }
  const matchesName = (
    r: { id: string; nameZh: string; nameEn: string },
    name: string,
  ) =>
    !!name &&
    [r.nameZh, r.nameEn, ...(aliases.get(r.id) ?? [])].some(
      (n) => n.toLowerCase() === name.toLowerCase(),
    );
  if (!existing) {
    for (const name of f.destinations ?? []) {
      const cities = config.cities.filter(
        (c) => c.status === 'enabled' && matchesName(c, name),
      );
      if (cities.length !== 1)
        issue('目的地「' + name + '」未找到唯一的启用城市', 'destinations');
      else if (!inquiry.destinations.includes(cities[0].id))
        inquiry.destinations.push(cities[0].id);
    }
  }
  // The itinerary service derives duration from the number of rows. Keep the
  // requested calendar intact even when some days have no arrangements yet.
  const rows = new Map(f.days?.map((d) => [d.number, d]));
  for (let number = 1; number <= inquiry.plannedDays; number++) {
    if (!rows.has(number)) rows.set(number, formDay.parse({ number }));
  }
  const days = [...rows.values()]
    .sort((a, b) => a.number - b.number)
    .map((d) => {
      const at = 'D' + d.number + ' ';
      const find = <
        T extends
          | WebsiteConfig['cities'][number]
          | WebsiteConfig['attractions'][number]
          | WebsiteConfig['hotels'][number],
      >(
        rows: T[],
        name: string,
        field: string,
        description: string,
        index?: number,
        refId?: string,
      ) => {
        const matches = rows.filter(
          (r) =>
            r.status === 'enabled' &&
            matchesName(r, name) &&
            (!refId || r.id === refId),
        );
        if (matches.length !== 1) {
          if (!refId && name && (field === 'visits' || field === 'hotels')) {
            changes.push(
              at +
                description +
                '「' +
                name +
                '」未匹配到唯一资源，按填写的名称保存。',
            );
            return;
          }
          issue(
            at +
              description +
              (name
                ? '「' +
                  name +
                  '」' +
                  (matches.length
                    ? '有多个匹配，请选择'
                    : '没有匹配，请改名或重新选择')
                : '还没有填写'),
            field,
            d.number,
            index,
          );
          return;
        }
        return matches[0];
      };
      const city = (
        name: string,
        field: string,
        description: string,
        index?: number,
      ) => find(config.cities, name, field, description, index)?.id ?? '';
      const departCityId = d.depart ? city(d.depart, 'depart', '出发城市') : '',
        endCityId = d.end ? city(d.end, 'end', '到达城市') : '',
        viaCityIds = d.via.map((name, i) => city(name, 'via', '途经城市', i)),
        overnightCityId = d.noStay
          ? null
          : d.overnight
            ? city(d.overnight, 'overnight', '住宿城市')
            : null;
      for (const [index, id] of viaCityIds.entries()) {
        if (
          id &&
          (id === departCityId ||
            id === endCityId ||
            viaCityIds.indexOf(id) !== index)
        )
          issue(
            at + '途经城市与当天出发、到达或其他途经城市重复',
            'via',
            d.number,
            index,
          );
      }
      if (d.noStay && (d.hotels.length || d.overnight))
        issue(
          at + '已选当晚不住宿，请移除酒店和住宿城市或取消勾选',
          'overnight',
          d.number,
        );
      const route = [departCityId, ...viaCityIds, endCityId, overnightCityId];
      const visitCities: (string | undefined)[] = [];
      const items = d.visits.map((v, index) => {
        const a = v.manual
          ? undefined
          : find(
              config.attractions.filter((r) => route.includes(r.cityId)),
              v.name,
              'visits',
              '景点',
              index,
              v.refId,
            );
        visitCities.push(a?.cityId);
        if (
          a &&
          (v.name !== a.nameZh ||
            v.description !== a.descriptionZh ||
            a.descriptionEn)
        )
          differences.push({
            day: d.number,
            index,
            name: v.name,
            before: v.description,
            after: [a.nameZh, a.descriptionZh, a.nameEn, a.descriptionEn]
              .filter(Boolean)
              .join('\n'),
          });
        return {
          id: randomUUID(),
          attractionId: a?.id ?? null,
          nameZh: v.name,
          nameEn: '',
          descriptionZh: v.description,
          descriptionEn: '',
          feeState: v.fee,
          appears: v.show && v.fee !== 'UNKNOWN',
        };
      });
      const legs = d.transport.map((t, index) => {
        const fromCityId = city(
            t.from,
            'transport',
            t.name + '的出发城市',
            index,
          ),
          toCityId = city(t.to, 'transport', t.name + '的到达城市', index);
        return {
          id: randomUUID(),
          routeId: null,
          fromCityId,
          toCityId,
          nameZh: t.name,
          nameEn: '',
          mode: t.mode,
          feeState: t.fee,
          isAirportPickup: t.pickup,
          isAirportDropoff: t.dropoff,
        };
      });
      const hotels = d.hotels.map((h, index) => {
        if (!overnightCityId && !d.noStay)
          issue(at + '请先填写住宿城市', 'overnight', d.number);
        if (!h.tier) issue(at + '请选择酒店档次', 'hotels', d.number, index);
        if (h.breakfast === undefined)
          issue(at + '请确认房间是否含早', 'hotels', d.number, index);
        const hotel =
          overnightCityId && h.name
            ? find(
                config.hotels.filter((r) => r.cityId === overnightCityId),
                h.name,
                'hotels',
                '酒店',
                index,
                h.refId,
              )
            : undefined;
        return {
          id: randomUUID(),
          configHotelId: hotel?.id ?? null,
          resourceId: null,
          nameZh: h.name,
          nameEn: hotel?.nameEn ?? '',
          cityId: overnightCityId,
          tier: h.tier,
          roomType: h.room,
          breakfastIncluded: h.breakfast,
        };
      });
      const meals = d.meals.map((r) => ({
        id: randomUUID(),
        slot: r.slot,
        restaurantZh: r.name,
        restaurantEn: '',
        resourceId: null,
        feeState: r.fee,
      }));
      if (new Set(meals.map((r) => r.slot)).size !== meals.length)
        issue(at + '同一餐次有多家餐厅，请选择', 'meals', d.number);
      const services = d.services.map((r) => ({
        id: randomUUID(),
        nameZh: r.name,
        nameEn: '',
        feeState: r.fee,
        appears: r.show && r.fee !== 'UNKNOWN',
      }));
      if (
        [...items, ...services, ...legs, ...meals].some(
          (r) => r.feeState === 'UNKNOWN',
        )
      )
        unknownFees.push(d.number);
      const id = randomUUID();
      const events = arrangeEvents(
        d,
        departCityId,
        items.map((v, i) => ({ id: v.id, city: visitCities[i] })),
        legs,
      );
      if (events.conflict) changes.push(at + '交通和游览的先后与路线不一致。');
      return {
        id,
        eventOrder: [
          ...(d.guide ? [id + '-guide'] : []),
          ...events.ids,
          ...hotels.map((h) => h.id),
          ...meals.map((m) => m.id),
          ...services.map((s) => s.id),
        ],
        dayNumber: d.number,
        departCityId,
        endCityId,
        viaCityIds,
        overnightCityId,
        internalRemark: d.internal,
        items,
        legs,
        hotels,
        meals,
        services,
        guideLanguage: d.guide,
      };
    });
  if (unknownFees.length)
    changes.push(
      (unknownFees.length === days.length && days.length > 1
        ? '每天都'
        : '第 ' + unknownFees.join('、') + ' 天') +
        '有费用待确认，暂不计为已含。',
    );
  const destinationNames = [
    ...new Set(
      days
        .flatMap((d) => [
          d.departCityId,
          ...d.viaCityIds,
          d.endCityId,
          d.overnightCityId,
        ])
        .flatMap((id) => config.cities.find((c) => c.id === id)?.nameZh ?? []),
    ),
  ];
  if (!f.title && destinationNames.length && inquiry.plannedDays) {
    f.title = (
      destinationNames.slice(0, 3).join('、') +
      ' ' +
      inquiry.plannedDays +
      ' 日游'
    ).slice(0, 150);
  }
  if (
    inquiry.plannedDays &&
    days.some((d) => d.dayNumber > inquiry.plannedDays)
  )
    issue('有安排超出服务天数，请核对天数或移除多余日期', 'plannedDays');
  const plan = plainToInstance(WebsiteCreateItineraryDto, {
    inquiryVersion: existing?.version ?? 1,
    title: f.title ?? '',
    duration: inquiry.plannedDays,
    serviceDates: inquiry.serviceDates,
    startDate: inquiry.startDate,
    pax: inquiry.pax,
    configVersion: config.version,
    days,
  });
  if (!issues.length) issues.push(...problems(plan));
  let normalized = plan;
  if (!issues.length)
    try {
      const validated = await site.assistantPreview(m, plan, inquiry, u);
      normalized = { ...plan, days: validated.days as typeof plan.days };
    } catch (e) {
      if (!(e instanceof BusinessException)) throw e;
      issues.push(e.message);
    }
  return {
    questions,
    issues: [...new Set(issues)],
    changes,
    locations,
    differences,
    destinationNames,
    requestedTier: tier ?? null,
    inquiry,
    owner,
    plan: normalized,
    coveredDays: (f.days ?? []).map((d) => d.number),
  };
}
