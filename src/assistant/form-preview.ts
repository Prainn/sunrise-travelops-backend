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
import type {
  WebsiteInquiry,
  WebsiteConfig,
  WebsiteDay,
} from '../website/website.types';
import type { WebsiteService } from '../website/website.service';
import {
  consecutiveServiceDays,
  sameServiceDates,
} from '../website/website-service-dates';
import type { User } from './shared';
export const label = z.string().trim().max(150);
export const formDay = z.strictObject({
  number: z.int().positive().max(365),
  depart: label.default(''),
  via: z.array(label).max(365).default([]),
  end: label.default(''),
  overnight: label.default(''),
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

// Missing city fields in a manual change must not become empty strings.
const changedDay = z.strictObject({
  number: formDay.shape.number,
  depart: label.optional(),
  via: formDay.shape.via.removeDefault().optional(),
  end: label.optional(),
  overnight: label.optional(),
});
export const manualPatch = fields.extend({
  days: z.array(changedDay).max(365).optional(),
});

export function editedFields(
  before: Fields,
  patch: z.infer<typeof manualPatch>,
): Fields {
  const { days, ...inquiry } = patch;
  if (!days) return inquiry;
  const updated = new Map<number, z.infer<typeof formDay>>();
  for (const row of days) {
    const current =
      updated.get(row.number) ??
      before.days?.find((d) => d.number === row.number);
    updated.set(
      row.number,
      formDay.parse({
        number: row.number,
        depart: row.depart ?? current?.depart,
        via: row.via ?? current?.via,
        end: row.end ?? current?.end,
        overnight: row.overnight ?? current?.overnight,
      }),
    );
  }
  return { ...inquiry, days: [...updated.values()] };
}

// Each edited day arrives in full. When a note accompanies it, only the
// cities the planner actually changed take precedence over the reply.
export function mergeManualDays(
  before: Fields,
  proposed: Fields,
  patch: Fields,
) {
  const days = patch.days?.map((manual) => {
    const old =
      before.days?.find((d) => d.number === manual.number) ??
      formDay.parse({ number: manual.number });
    const next = proposed.days?.find((d) => d.number === manual.number);
    if (!next) return manual;
    return {
      number: manual.number,
      depart: old.depart === manual.depart ? next.depart : manual.depart,
      via: isDeepStrictEqual(old.via, manual.via) ? next.via : manual.via,
      end: old.end === manual.end ? next.end : manual.end,
      overnight:
        old.overnight === manual.overnight ? next.overnight : manual.overnight,
    };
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
// Use the same set of fields for preview and confirmation, including when
// the planner resumes a stored preview. Details belong to the itinerary editor.
export function cityDay({
  id,
  dayNumber,
  departCityId,
  endCityId,
  viaCityIds,
  overnightCityId,
}: Pick<
  WebsiteDay,
  | 'id'
  | 'dayNumber'
  | 'departCityId'
  | 'endCityId'
  | 'viaCityIds'
  | 'overnightCityId'
>) {
  return {
    id,
    dayNumber,
    departCityId,
    endCityId,
    viaCityIds: viaCityIds ?? [],
    overnightCityId,
    eventOrder: [],
    internalRemark: '',
    guideLanguage: '',
    items: [],
    legs: [],
    hotels: [],
    meals: [],
    services: [],
  };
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
    questions,
    receivedAt = null,
  }: {
    changes: string[];
    questions: string[];
    receivedAt?: string | null;
  },
) {
  const issues: string[] = [],
    changes = [...notices];
  const aliases = new Map(catalog.cities.map((r) => [r.id, r.aliases]));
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
      issue('服务日期或天数与原询盘不一致，请核对。', 'inquiryCalendar');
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
      receivedAt,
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
  // A service day exists even if its city is not yet known. The calendar
  // determines the row count, independent of the number or order of replies.
  const rows = new Map(f.days?.map((d) => [d.number, d]));
  const coveredDays: number[] = [];
  const days = Array.from({ length: inquiry.plannedDays ?? 0 }, (_, index) => {
    const number = index + 1;
    const d = rows.get(number) ?? formDay.parse({ number });
    const at = 'D' + number + ' ';
    const city = (
      name: string,
      field: string,
      description: string,
      index?: number,
    ) => {
      const matches = config.cities.filter(
        (r) => r.status === 'enabled' && matchesName(r, name),
      );
      if (matches.length === 1) return matches[0].id;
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
        number,
        index,
      );
      return '';
    };
    const departCityId = d.depart ? city(d.depart, 'depart', '出发城市') : '',
      endCityId = d.end ? city(d.end, 'end', '到达城市') : '',
      viaCityIds = d.via.map((name, i) => city(name, 'via', '途经城市', i)),
      overnightCityId = d.overnight
        ? city(d.overnight, 'overnight', '住宿城市')
        : null;
    if (
      departCityId ||
      endCityId ||
      viaCityIds.some(Boolean) ||
      overnightCityId
    )
      coveredDays.push(number);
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
    return cityDay({
      id: randomUUID(),
      dayNumber: number,
      departCityId,
      endCityId,
      viaCityIds,
      overnightCityId,
    });
  });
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
  const cities = destinationNames.length ? destinationNames : f.destinations;
  const hasGap = inquiry.serviceDates?.some(
    (_, i) => i > 0 && !consecutiveServiceDays(inquiry.serviceDates, i + 1),
  );
  const suffix = ' ' + inquiry.plannedDays + (hasGap ? ' 个服务日' : ' 日游');
  const title =
    cities?.length && inquiry.plannedDays
      ? cities.join('、').slice(0, 150 - suffix.length) + suffix
      : '';
  if (inquiry.plannedDays) {
    for (const d of rows.values()) {
      if (d.number <= inquiry.plannedDays) continue;
      const cities = [
        ...new Set([d.depart, ...d.via, d.end, d.overnight].filter(Boolean)),
      ];
      if (cities.length)
        changes.push(
          '第 ' +
            d.number +
            ' 天超出服务天数，' +
            cities.join('、') +
            '不在本次行程内。',
        );
    }
  }
  const plan = plainToInstance(WebsiteCreateItineraryDto, {
    inquiryVersion: existing?.version ?? 1,
    title: f.title ?? title,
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
      const { dayNumber, cityId } = e.details;
      const day = days.find((d) => d.dayNumber === dayNumber);
      if (day && typeof cityId === 'string') {
        if (
          !existing &&
          inquiry.destinations.length &&
          !inquiry.destinations.includes(cityId)
        ) {
          issue('D' + day.dayNumber + ' ' + e.message, 'destinations');
        } else {
          const index = day.viaCityIds.indexOf(cityId);
          const field =
            day.departCityId === cityId
              ? 'depart'
              : day.endCityId === cityId
                ? 'end'
                : index >= 0
                  ? 'via'
                  : 'overnight';
          issue(
            'D' + day.dayNumber + ' ' + e.message,
            field,
            day.dayNumber,
            field === 'via' ? index : undefined,
          );
        }
      } else issues.push(e.message);
    }
  return {
    questions,
    issues: [...new Set(issues)],
    changes,
    locations,
    destinationNames,
    inquiry,
    owner,
    plan: normalized,
    coveredDays,
  };
}
