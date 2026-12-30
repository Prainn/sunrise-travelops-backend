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
import {
  consecutiveServiceDays,
  sameServiceDates,
  websiteDayDate,
} from '../website/website-service-dates';
import {
  arrangeEvents,
  orderTransferDay,
  type reconcile,
} from './form-arrangements';
import { type User } from './shared';
const label = z.string().trim().max(150),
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
const activity = z.strictObject({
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
  confirmedNoStay: z.boolean().optional(),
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
        confirmedFor: hotelTier.optional(),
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
  unresolved: z.array(z.string().max(500)).max(500).optional(),
});
export type Fields = z.infer<typeof fields>;
type Day = z.infer<typeof formDay>;

// Interpret omissions before applying defaults. A hotel-only correction must
// not turn a missing transport/visits list into a request to erase the day.
const modelDay = z.strictObject({
  number: formDay.shape.number,
  depart: label.optional(),
  via: formDay.shape.via.removeDefault().optional(),
  end: label.optional(),
  overnight: label.optional(),
  noStay: formDay.shape.noStay,
  guide: label.optional(),
  internal: formDay.shape.internal.removeDefault().optional(),
  meals: formDay.shape.meals.removeDefault().optional(),
  transport: formDay.shape.transport.removeDefault().optional(),
  visits: z.array(activity).optional(),
  services: z.array(activity).optional(),
  hotels: z
    .array(
      z.strictObject({
        name: label.optional(),
        room: label.optional(),
        tier: hotelTier.optional(),
        breakfast: z.boolean().optional(),
      }),
    )
    .optional(),
});
const proposed = fields
  .omit({
    customerName: true,
    contactInfo: true,
    originalMessage: true,
    acquisitionSource: true,
    contactChannel: true,
    destinations: true,
  })
  .extend({
    type: z.literal('json_object').optional(),
    days: z.array(modelDay).max(365).optional(),
  });

function updateDay(delta: z.infer<typeof modelDay>, old?: Day) {
  const next = { ...old, ...delta };
  if (delta.noStay) {
    next.overnight = delta.overnight ?? '';
    next.hotels = delta.hotels ?? [];
  } else if (delta.hotels?.length || delta.overnight) {
    delete next.noStay;
    delete next.confirmedNoStay;
  }
  if (old?.hotels.length === 1 && delta.hotels?.length === 1) {
    // Only the editable values carry over. A different hotel or tier needs
    // a new resource match / confirmation, checked in reconcile().
    const { name, tier, room, breakfast } = old.hotels[0];
    next.hotels = [{ name, tier, room, breakfast, ...delta.hotels[0] }];
  }
  return next;
}

export function extractionFields(draft?: Fields) {
  return proposed
    .transform<z.input<typeof fields>>(({ days, ...facts }) => {
      // Never copy a provider's format marker, or restyle correspondence and manual edits.
      delete facts.type;
      if (facts.requirements && /[\p{Script=Han}]/u.test(facts.requirements))
        facts.requirements = facts.requirements.replace(
          /[；;] *(?=[\d\p{Script=Han}])/gu,
          '。',
        );
      if (facts.title)
        facts.title = facts.title
          .replace(/([天日])询盘$/, '$1游')
          .replace(/询盘$/, '行程');
      return {
        ...facts,
        ...(days && {
          days: days.map((day) =>
            updateDay(
              day,
              draft?.days?.find((old) => old.number === day.number),
            ),
          ),
        }),
      };
    })
    .pipe(fields);
}
export const modelFields = extractionFields();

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
    if (
      old.hotels.length === 1 &&
      manual.hotels.length === 1 &&
      next.hotels.length === 1
    ) {
      const hotel = manual.hotels[0];
      const previous = old.hotels[0];
      if (hotel.name === previous.name && hotel.refId === previous.refId)
        merged.hotels = [applyManualEdits(previous, hotel, next.hotels[0])];
    }
    return merged;
  });
  return { ...patch, ...(days && { days }) };
}
export const prompt = `把 text 中计调选中的资料填入询盘和逐日行程。计调的最新说明优先。助手回复可作行程草稿，建议和假设不算客户要求。只录入明确的信息，不安排新行程或代选资源。未知字段省略，需要计调澄清的内容写成简短问题放入 unresolved。必填项由表单另行检查。
只返回下列字段组成的 JSON 对象，文字用中文，专名按原文。日期格式 YYYY-MM-DD。
{country:客户所在国家或地区,requirements:简短的最新需求摘要,plannedDays:服务天数,startDate:首日,serviceDates:自选服务日期数组,pax:总人数,title:行程名,days:[{number:从1起的日序,depart:出发城市,via:途经城市数组,end:到达城市,overnight:住宿城市,noStay:明确不住宿的布尔值,visits:[{name,order,description,show,fee}],transport:[{name,order,from:城市,to:城市,mode:hsr|private_vehicle|flight|other,fee,pickup:接机布尔值,dropoff:送机布尔值}],meals:[{slot:breakfast|lunch|dinner,name,fee}],hotels:[{name,tier:A|B|C|D,room:房型和间数,breakfast:含早布尔值}],services:[{name,show,fee}],guide:导游语言,internal:当天内部备注}],unresolved:字符串数组}
tier 由 A 到 D 依次为五星、四星、三星、二星及以下。order 是游览和交通共用的当天顺序号。show 是是否对客展示的布尔值。fee 取 INCLUDED、EXCLUDED、OPTIONAL、SELF_PAY、RECOMMENDED 或 UNKNOWN。
有 draft 时只返回变更字段，逐日变更带上 number，改动的数组给出完整新内容。摘要与更正保持一致。疑问已解决时 unresolved 填 []。`;
export function merge(a: Fields, b: Fields) {
  const days = new Map((a.days ?? []).map((d) => [d.number, d]));
  const seen = new Set<number>(),
    unresolved = [...(b.unresolved ?? a.unresolved ?? [])];
  for (const d of b.days ?? []) {
    if (seen.has(d.number)) unresolved.push('D' + d.number + ' 重复，请确认');
    seen.add(d.number);
    days.set(d.number, d);
  }
  return {
    ...a,
    ...b,
    days: [...days.values()].sort((x, y) => x.number - y.number),
    unresolved,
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
// Only flag a negative statement tied to this specific service day.
export function summarySaysNoStay(
  summary: string,
  date: string | null,
  number: number,
) {
  const labels = ['D' + number + '(?!\\d)', '第\\s*' + number + '\\s*[天晚]'];
  if (date) {
    const [, month, day] = date.split('-').map(Number);
    labels.push(date, month + '月0?' + day + '[日号]');
  }
  return new RegExp(
    '(?<![\\d-])(?:' +
      labels.join('|') +
      ')[^0-9。；;，,\\n]{0,12}(?:不住宿|不住店|无需住宿|不安排住宿)',
    'i',
  ).test(summary);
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
  reviewed: ReturnType<typeof reconcile>,
) {
  // An appended itinerary cannot edit or replace the existing inquiry summary.
  const summaryIssues = existing ? [] : reviewed.issues;
  const issues = [...(f.unresolved ?? []), ...summaryIssues],
    changes: string[] = [...reviewed.changes];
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
  for (const message of summaryIssues)
    locations.push({ message, field: 'requirements' });
  const visible = [
    f.title,
    f.requirements,
    f.originalMessage,
    ...(f.days ?? []).flatMap((d) => [
      d.guide,
      ...d.visits.flatMap((v) => [v.name, v.description]),
      ...d.meals.map((v) => v.name),
      ...d.services.map((v) => v.name),
      ...d.transport.map((v) => v.name),
      ...d.hotels.map((v) => v.room),
    ]),
  ];
  if (
    visible.some(
      (s) =>
        s &&
        /内部成本|底价|采购价|投诉|利润|计调经验|内部备注|internal cost|margin|complaint/i.test(
          s,
        ),
    )
  )
    issues.push('请将成本、投诉和内部说明移至内部备注');
  if (!existing && !f.originalMessage)
    changes.push('没有单独的客户原话。保存时会在需求摘要前标明“计调整理”。');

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
    const matches = await m.query<
      { id: string; name: string; fromLetter: boolean }[]
    >(
      `SELECT i.id,i.name,lower($2) IN (lower(i.name),lower(i.english_name),lower(i.code)) AS "fromLetter"
       FROM system_business_dictionary_items i JOIN system_business_dictionary_types t ON t.id=i.type_id
       WHERE t.code='country-region' AND i.status='enabled' AND i.deleted_at IS NULL AND t.deleted_at IS NULL
         AND (lower($1) IN (lower(i.name),lower(i.english_name),lower(i.code))
           OR lower($2) IN (lower(i.name),lower(i.english_name),lower(i.code)))`,
      [f.country || null, reviewed.origin ?? null],
    );
    const selfReported = matches.filter((row) => row.fromLetter);
    const countries = selfReported.length ? selfReported : matches;
    if (countries.length === 1) {
      f.country = countries[0].name;
    } else issue('请从列表中选择客户所在的国家或地区', 'country');
    if (!f.customerName) issue('请填写客户称呼', 'customerName');
    if (!f.requirements) issue('请填写需求摘要', 'requirements');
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
  const hasHotels = f.days?.some((day) => day.hotels.length);
  const calendar = {
    startDate: inquiry.startDate ?? null,
    serviceDates: inquiry.serviceDates ?? null,
  };
  let previousEndCityId: string | undefined;
  const days = (f.days ?? []).map((d, i) => {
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
    // The day and a single vehicle share a route editor. Ask once without
    // treating missing endpoints as valid, or hiding a bad city selection.
    const leg = d.transport.length === 1 ? d.transport[0] : undefined;
    const gaps =
      leg && (!leg.from || !leg.to)
        ? [
            !d.depart && '当天出发城市',
            !d.end && '当天到达城市',
            !leg.from && '这段交通的起点',
            !leg.to && (leg.from ? '这段交通的终点' : '终点'),
          ].filter(Boolean)
        : [];
    if (gaps.length > 1) {
      const target = !d.depart ? 'depart' : !d.end ? 'end' : 'transport';
      issue(
        at + '请补齐' + gaps.join('、') + '，并核对当天顺序',
        target,
        d.number,
        target === 'transport' ? 0 : undefined,
      );
    }
    const city = (
      name: string,
      field: string,
      description: string,
      index?: number,
    ) =>
      !name && gaps.length > 1 && ['depart', 'end', 'transport'].includes(field)
        ? ''
        : (find(config.cities, name, field, description, index)?.id ?? '');
    const departCityId = city(d.depart, 'depart', '出发城市'),
      endCityId = city(d.end, 'end', '到达城市'),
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
    const date = websiteDayDate(calendar, d.number);
    if (
      d.noStay &&
      !d.confirmedNoStay &&
      hasHotels &&
      d.number < (inquiry.plannedDays ?? 0) &&
      consecutiveServiceDays(inquiry.serviceDates, d.number + 1) &&
      !d.hotels.length &&
      !d.overnight
    ) {
      issue(
        at +
          (date ? date.slice(5) + ' ' : '') +
          '次日还有行程，请补住宿或确认这晚不住酒店',
        'stayCheck',
        d.number,
      );
    }
    if (d.hotels.length) {
      if (
        /(?:当晚|这晚|今晚|当天|^)\s*(?:[\p{Script=Han}]{0,8})?(?:不住宿|不住店|无需住宿|不安排住宿)/u.test(
          d.internal,
        )
      )
        issue(
          at + '已有酒店，内部备注仍写着不住宿，请核对',
          'internal',
          d.number,
        );
      if (
        !existing &&
        f.requirements &&
        summarySaysNoStay(f.requirements, date, d.number)
      )
        issue(
          at + '已有酒店，需求摘要仍写着这晚不住宿，请核对',
          'requirements',
        );
    }
    const route = [departCityId, ...viaCityIds, endCityId, overnightCityId];
    if (
      previousEndCityId &&
      departCityId &&
      f.days?.[i - 1].number === d.number - 1 &&
      previousEndCityId !== departCityId &&
      consecutiveServiceDays(inquiry.serviceDates, d.number)
    )
      issue(at + '出发城市与前一天的到达城市不一致', 'depart', d.number);
    previousEndCityId = endCityId;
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
      if (a && reviewed.modelDays.has(d.number)) {
        // Resource descriptions replace the draft. Keep the actual time in the private day note.
        const when = v.description
          .trim()
          .match(
            /^(上午|下午|早上|中午|午后|傍晚|晚上|\d{1,2}:\d{2})\s*(?:前往|游览|参观|逛)?[。.]?$/,
          )?.[1];
        if (
          when &&
          !(d.internal.includes(when) && d.internal.includes(v.name))
        ) {
          const note = [d.internal, when + v.name].filter(Boolean).join('，');
          if (note.length <= 200) d.internal = note;
          else
            issue(
              at + '当天备注已满，请核对「' + when + v.name + '」的时间',
              'internal',
              d.number,
            );
        }
      }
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
    if (reviewed.modelDays.has(d.number)) {
      const change = orderTransferDay(
        d,
        departCityId,
        endCityId,
        visitCities,
        reviewed.localCar,
      );
      if (change) changes.push(change);
    }
    // "专车去公园" can describe a transfer alone. Flag it for review
    // when there is no corresponding visit, without inventing a ticket.
    for (const leg of d.transport) {
      const destination = leg.name
        .match(/(?:专车|包车|乘车)(?:去|前往|到)(.{2,})$/)?.[1]
        ?.trim();
      if (
        !destination ||
        leg.mode !== 'private_vehicle' ||
        d.visits.some((v) => v.name === destination)
      )
        continue;
      const places = config.attractions.filter(
        (a) =>
          a.status === 'enabled' &&
          route.includes(a.cityId) &&
          matchesName(a, destination),
      );
      if (
        places.length === 1 &&
        !items.some((v) => v.attractionId === places[0].id)
      )
        changes.push(
          at +
            '「' +
            destination +
            '」只写在用车安排里。如需游览，请在当天添加景点。',
        );
    }
    const legs = d.transport.map((t, index) => {
      const fromCityId = city(
          t.from,
          'transport',
          t.name + '的出发城市',
          index,
        ),
        toCityId = city(t.to, 'transport', t.name + '的到达城市', index);
      if (
        departCityId &&
        endCityId &&
        fromCityId &&
        toCityId &&
        (!route.includes(fromCityId) || !route.includes(toCityId))
      )
        issue(
          at +
            t.name +
            '的起点或终点不在当天路线中，请核对 ' +
            t.from +
            ' → ' +
            t.to,
          'transport',
          d.number,
          index,
        );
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
      if (
        reviewed.tier &&
        h.tier &&
        h.tier !== reviewed.tier &&
        !d.hotels.some((other) => other.tier === reviewed.tier) &&
        h.confirmedFor !== reviewed.tier
      ) {
        issue(
          at + '酒店档次与客人要求不同，请更改或确认保留',
          'hotels',
          d.number,
          index,
        );
      }
      if (h.breakfast === undefined)
        issue(at + '请确认房间是否含早', 'hotels', d.number, index);
      const hotel = overnightCityId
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
    if (events.conflict)
      issue(
        at + '交通和游览的先后与所在城市不符，请按实际顺序调整',
        'transport',
        d.number,
      );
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
  const covered = new Set(days.map((d) => d.dayNumber));
  for (let n = 1; n <= inquiry.plannedDays; n++) {
    if (covered.has(n)) continue;
    const first = n;
    while (n < inquiry.plannedDays && !covered.has(n + 1)) n++;
    issue(
      '请补充 D' + first + (n > first ? '–D' + n : '') + ' 安排',
      'depart',
      first,
    );
  }
  if (
    inquiry.plannedDays &&
    days.some((d) => d.dayNumber > inquiry.plannedDays)
  )
    issue('有安排超出服务天数，请核对天数或移除多余日期', 'plannedDays');
  if (!days.length && !inquiry.plannedDays) issues.push('请补充逐日安排');
  const dailyText = days
    .flatMap((day) => [
      day.internalRemark,
      ...day.legs.map((leg) => leg.nameZh),
    ])
    .join(' ');
  const times = [
    ...new Set(
      f.requirements?.match(/(?<!\d)(?:[01]?\d|2[0-3]):[0-5]\d(?!\d)/g) ?? [],
    ),
  ];
  const missingTimes = times.filter((value) => !dailyText.includes(value));
  if (missingTimes.length)
    changes.push(
      '摘要中的 ' +
        missingTimes.join('、') +
        ' 未出现在交通或当天备注里，请核对接送时间',
    );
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
    issues: [...new Set(issues)],
    changes,
    locations,
    differences,
    destinationNames,
    requestedTier: reviewed.tier ?? null,
    inquiry,
    owner,
    plan: normalized,
    coveredDays: days.map((d) => d.dayNumber),
  };
}
