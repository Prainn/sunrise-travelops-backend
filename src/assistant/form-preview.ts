import { randomUUID } from 'node:crypto';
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
const activity = z.strictObject({
  name: label.min(1),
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
  visits: z.array(activity).default([]),
  transport: z
    .array(
      z.strictObject({
        name: label,
        from: label,
        to: label,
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
        name: label,
        tier: z.enum(['A', 'B', 'C', 'D']).optional(),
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
export const prompt = `只提取计调勾选的消息或本轮补充，不规划或补选。助手回复可作为行程草稿，不能把建议、提问或假设当作客户承诺，不从助手回复提取客户身份。计调明确更正优先。未提供的字段省略，不返回 null。不推断客户姓名、联系方式、国籍。
返回 JSON 对象 {country:国家原名,requirements:可对客的明确需求说明,plannedDays:总天数,startDate:YYYY-MM-DD,serviceDates:仅自选不连续服务日数组,pax:总人数,title:标题,days:[{number:日序号,depart:出发城市,via:途经城市数组,end:结束城市,overnight:住宿城市,visits:[{name,description,show,fee}],transport:[{name,from:城市,to:城市,mode:hsr|private_vehicle|flight|other,fee,pickup:接机布尔,dropoff:送机布尔}],meals:[{slot:breakfast|lunch|dinner,name,fee}],hotels:[{name,tier:A|B|C|D,room,breakfast:布尔}],services:[{name,show,fee}],guide:导游语言,internal:仅内部备注}],unresolved:仍有歧义、无法保存的限制原文和日序号的字符串数组}。
中文和数字日序都按天展开，区间含首尾，连续两段共用的边界日只写一次，当天从前一城市到后一城市。连续服务时当天从前一天结束城市出发。只说在某城玩也要写入 days，不编造酒店、景点或交通方式。明确送机在末日目的城市记录 dropoff=true，方式未定用 other。未知费用用 UNKNOWN，未明确展示 show 为 false。fee 只能 INCLUDED,EXCLUDED,OPTIONAL,SELF_PAY,RECOMMENDED,UNKNOWN。不得把自订酒店写为我方酒店。保留备选、自理、不含及冲突。成本投诉和内部信息只能写 internal。
有 draft 时 text 是计调本次补充，只输出变动字段，变动日返回完整当日，保留未改内容。unresolved 只列尚未解决的歧义，已全部解决时返回 []。缺少必填字段由系统另行校验。不要以猜测填补空白。`;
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
) {
  const issues = [...(f.unresolved ?? [])],
    changes: string[] = [];
  const visible = [
    f.title,
    f.requirements,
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
  if (!existing && f.requirements)
    changes.push('需求说明取自整理稿，请核对客户原话');
  if (!f.title) changes.push('行程标题留空');
  let inquiry: WebsiteCreateInquiryDto;
  const dates = f.serviceDates?.slice().sort() ?? null;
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
    const countries = await m.query<{ id: string }[]>(
      `SELECT i.id FROM system_business_dictionary_items i JOIN system_business_dictionary_types t ON t.id=i.type_id WHERE t.code='country-region' AND i.status='enabled' AND i.deleted_at IS NULL AND t.deleted_at IS NULL AND lower($1) IN (lower(i.name),lower(i.english_name),lower(i.code))`,
      [f.country || null],
    );
    if (countries.length !== 1) issues.push('请提供唯一有效的国家或地区');
    if (!f.customerName) issues.push('请补充客户称呼');
    if (!f.requirements) issues.push('请补充需求说明');
    if (!dates && !f.plannedDays) issues.push('请确认服务天数');
    if (dates && f.plannedDays && dates.length !== f.plannedDays)
      issues.push('自选服务日期与天数不一致');
    if (dates && dates.length !== new Set(dates).size)
      issues.push('自选服务日期重复');
    inquiry = plainToInstance(WebsiteCreateInquiryDto, {
      businessUnit: 'website',
      ownerId,
      countryItemId: countries[0]?.id,
      customerName: f.customerName,
      contactInfo: f.contactInfo ?? '',
      requirements: f.requirements,
      startDate: dates?.[0] ?? f.startDate ?? null,
      serviceDates: dates,
      plannedDays: dates?.length ?? f.plannedDays,
      pax: f.pax ?? null,
    });
    if (!issues.length) issues.push(...problems(inquiry));
  }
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
    ) => {
      const matches = rows.filter(
        (r) =>
          name &&
          r.status === 'enabled' &&
          [r.nameZh, r.nameEn].some(
            (n) => n.toLowerCase() === name.toLowerCase(),
          ),
      );
      if (matches.length !== 1) {
        issues.push(
          at +
            (name || '城市') +
            (matches.length ? '有多个匹配，请明确' : '未匹配，请核对'),
        );
        return;
      }
      return matches[0];
    };
    const city = (name: string) => find(config.cities, name)?.id ?? '';
    const departCityId = city(d.depart),
      endCityId = city(d.end),
      viaCityIds = d.via.map(city),
      overnightCityId = d.overnight ? city(d.overnight) : null;
    const route = [departCityId, ...viaCityIds, endCityId, overnightCityId];
    if (
      previousEndCityId &&
      departCityId &&
      f.days?.[i - 1].number === d.number - 1 &&
      previousEndCityId !== departCityId &&
      (!inquiry.serviceDates ||
        Date.parse(inquiry.serviceDates[d.number - 1]) -
          Date.parse(inquiry.serviceDates[d.number - 2]) ===
          86400000)
    )
      issues.push(at + '与前一天结束城市不衔接');
    previousEndCityId = endCityId;
    const items = d.visits.map((v) => {
      const a = v.manual
        ? undefined
        : find(
            config.attractions.filter((r) => route.includes(r.cityId)),
            v.name,
          );
      if (
        a &&
        (v.name !== a.nameZh ||
          v.description !== a.descriptionZh ||
          a.descriptionEn)
      )
        changes.push(
          at + v.name + ' 将使用资源的中英文名称和描述，请对照整理稿',
        );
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
    const legs = d.transport.map((t) => {
      const fromCityId = city(t.from),
        toCityId = city(t.to);
      if (!route.includes(fromCityId) || !route.includes(toCityId))
        issues.push(at + t.name + ' 与当天路线不一致');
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
    const hotels = d.hotels.map((h) => {
      if (!overnightCityId || !h.tier || h.breakfast === undefined)
        issues.push(at + '请核对住宿城市、酒店档次及含早情况');
      const hotel = find(
        config.hotels.filter((r) => r.cityId === overnightCityId),
        h.name,
      );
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
      issues.push(at + '同一餐次有多家餐厅，请选择');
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
      changes.push(at + '未说明的费用按未知处理');
    return {
      id: randomUUID(),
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
  const covered = new Set(days.map((d) => d.dayNumber));
  for (let n = 1; n <= inquiry.plannedDays; n++) {
    if (covered.has(n)) continue;
    const first = n;
    while (n < inquiry.plannedDays && !covered.has(n + 1)) n++;
    issues.push('请补充 D' + first + (n > first ? '–D' + n : '') + ' 安排');
  }
  if (
    inquiry.plannedDays &&
    days.some((d) => d.dayNumber > inquiry.plannedDays)
  )
    issues.push('请核对超出服务天数的逐日安排');
  if (!days.length && !inquiry.plannedDays) issues.push('请补充逐日安排');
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
    inquiry,
    owner,
    plan: normalized,
    coveredDays: days.map((d) => d.dayNumber),
  };
}
