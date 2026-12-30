import { z } from 'zod';
import { expandDays } from './form-day-ranges';
import { activity, fields, formDay, label, type Fields } from './form-preview';
import { mask } from './shared';
import type { DialogueTurn } from './models.service';

export const prompt = `任务：和计调一起填写询盘和行程。根据对话整理客户需求摘要，提取已知字段，以最新说明为准。有疑问直接问计调。
输入：messages 是按时间排列的所选聊天，user 为计调提供的资料，assistant 为助手的提问或草稿。姓名和联系方式由本地填写，hasCustomerName 表示已有称呼。draft 是最新表单，note 是计调的补充。更正时返回变更字段，按日序更新，日内列表整项替换。
输出：中文 JSON，字段如下，未知可省略。
{
plannedDays:行程天数, requirements:需求摘要, startDate:首日 YYYY-MM-DD, serviceDates:不连续服务日期数组, pax:同行人数, country:客源国家或地区,
daily:{city:每天所在城市, privateCar:每天是否用专车, guide:每天的导游语言},
days:[{number:第几天, through:相同安排持续到第几天, city:所在城市, departCity:出发城市, via:途经城市数组, endCity:结束城市, overnight:住宿城市, noStay:当晚不住店, guide:导游语言, internal:当天时刻及备注,
transport:[{name:交通名称, mode:private_vehicle|hsr|flight|other, fromCity:出发城市, toCity:到达城市, pickup:接机, dropoff:送机, order, fee}],
visits:[{name:景点名称, order, description, fee, show}], hotels:[{name:酒店名称, stars, room, breakfast}],
meals:[{slot:breakfast|lunch|dinner, name, fee}], services:[{name, description, fee, show}]}],
lodging:{stars:星数, room:房型及间数, breakfast:是否含早},
contactChannel:Email|WhatsApp|Website|WeChat|Referral, acquisitionSource:获客来源, letters:[{id:来信所在的 user 消息序号, first:原信开头短句, last:原信结尾短句含落款}],
title:行程名, questions:[给计调的问题]
}
daily 适用于每一天，lodging 适用于每个住宿晚。order 是交通与游览共用的先后次序。fee 为费用状态 UNKNOWN、INCLUDED、EXCLUDED、OPTIONAL、SELF_PAY、RECOMMENDED。show 为是否对客展示。`;

type Day = z.infer<typeof formDay>;
export type SelectedMessage = {
  id: number;
  role: 'user' | 'assistant';
  text: string;
};

// Selected messages keep their original numbering for letter extraction.
// Replay only the conversation. The latest draft travels with the current note.
export function formHistory(
  messages: SelectedMessage[],
  corrections: string[],
  questionsBefore: Record<number, string[]> = {},
) {
  const history: DialogueTurn[] = [{ role: 'user', content: { messages } }];
  for (const [i, note] of corrections.entries()) {
    const questions = questionsBefore[i];
    if (questions?.length)
      history.push({ role: 'assistant', content: { questions } });
    if (i < corrections.length - 1)
      history.push({ role: 'user', content: { note } });
  }
  return history;
}

const starTiers = ['D', 'D', 'C', 'B', 'A'] as const;
const room = z.object({
  stars: z.int().min(1).max(5).optional(),
  room: label.optional(),
  breakfast: z.boolean().optional(),
});
const daily = z.object({
  city: label.optional(),
  privateCar: z.boolean().optional(),
  guide: label.optional(),
});
const modelActivity = z.object(activity.omit({ manual: true }).shape);
const transport = formDay.shape.transport.removeDefault().element;
const leg = z.object(transport.omit({ from: true, to: true }).shape).extend({
  name: label.optional(),
  mode: transport.shape.mode.optional(),
  fromCity: label.optional(),
  toCity: label.optional(),
});
const modelDay = z.object({
  number: formDay.shape.number,
  through: formDay.shape.number.optional(),
  city: label.optional(),
  departCity: label.optional(),
  via: formDay.shape.via.removeDefault().optional(),
  endCity: label.optional(),
  overnight: label.optional(),
  noStay: formDay.shape.noStay,
  guide: label.optional(),
  internal: formDay.shape.internal.removeDefault().optional(),
  meals: z
    .array(z.object(formDay.shape.meals.removeDefault().element.shape))
    .optional(),
  transport: z.array(leg).optional(),
  visits: z.array(modelActivity).optional(),
  services: z.array(modelActivity).optional(),
  hotels: z.array(room.extend({ name: label.optional() })).optional(),
});

// Only typed business fields can cross from the model into the form. Unknown
// output keys are ignored; IDs, personal data and review flags have no binding.
const response = z.object({
  ...fields.pick({
    country: true,
    requirements: true,
    plannedDays: true,
    startDate: true,
    serviceDates: true,
    pax: true,
    title: true,
    acquisitionSource: true,
  }).shape,
  contactChannel: z
    .enum(['Email', 'WhatsApp', 'Website', 'WeChat', 'Referral'])
    .optional(),
  letters: z
    .array(
      z.object({
        id: z.int().positive(),
        first: z.string().trim().min(1),
        last: z.string().trim().min(1),
      }),
    )
    .max(100)
    .optional(),
  daily: daily.optional(),
  lodging: room.optional(),
  days: z.array(modelDay).max(365).optional(),
  questions: z.array(z.string()).optional(),
});

// A blank model field is an omission. Empty lists and false are meaningful
// updates. Manual edits always use the separate strict fields schema.
function present(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(present);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== null && (typeof v !== 'string' || v.trim()))
        .map(([k, v]) => [k, present(v)]),
    );
  return value;
}
// Decode independently so one malformed field never discards valid details or
// questions. A row without its required key is skipped, never given a guessed ID.
export function formDecoder(report?: (issues: z.core.$ZodIssue[]) => void) {
  return z.record(z.string(), z.unknown()).transform((raw) => {
    const input = present(raw) as Record<string, unknown>;
    const parsed = response.safeParse(input);
    if (parsed.success) return parsed.data;
    report?.(parsed.error.issues);
    for (const { path } of parsed.error.issues) {
      const parent = path
        .slice(0, -1)
        .reduce<unknown>(
          (row, key) =>
            row && typeof row === 'object' && Object.hasOwn(row, key)
              ? (row as Record<PropertyKey, unknown>)[key]
              : undefined,
          input,
        );
      const field = path.at(-1);
      if (parent && typeof parent === 'object' && field !== undefined)
        delete (parent as Record<PropertyKey, unknown>)[field];
    }
    const cleaned = response.safeParse(input);
    if (cleaned.success) return { ...cleaned.data, partial: true };
    for (const key of new Set(
      cleaned.error.issues.map((issue) => String(issue.path[0])),
    )) {
      const rows = input[key];
      if (Array.isArray(rows)) {
        const valid = rows.filter(
          (_, i) =>
            !cleaned.error.issues.some(
              ({ path }) => path[0] === key && path[1] === i,
            ),
        );
        if (valid.length) {
          input[key] = valid;
          continue;
        }
      }
      delete input[key];
    }
    return { ...response.parse(input), partial: true };
  });
}
export const modelFields = formDecoder();
type Response = z.infer<typeof response> & { partial?: boolean };
export type Common = Pick<Response, 'daily' | 'lodging'>;

function hotelFields<T extends z.infer<typeof room>>(input: T) {
  const { stars, ...rest } = input;
  return { ...rest, ...(stars && { tier: starTiers[stars - 1] }) };
}

export function modelDraft(f: Fields) {
  return {
    destinations: f.destinations,
    country: f.country,
    requirements: f.requirements,
    plannedDays: f.plannedDays,
    startDate: f.startDate,
    serviceDates: f.serviceDates,
    pax: f.pax,
    title: f.title,
    contactChannel: f.contactChannel,
    acquisitionSource: f.acquisitionSource,
    days: f.days?.map(({ visits, hotels, transport, depart, end, ...day }) => ({
      ...day,
      departCity: depart,
      endCity: end,
      transport: transport.map(({ from, to, ...leg }) => ({
        ...leg,
        fromCity: from,
        toCity: to,
      })),
      visits: visits.map((v) => modelActivity.parse(v)),
      services: day.services.map((v) => modelActivity.parse(v)),
      hotels: hotels.map(({ name, room, breakfast, tier }) => ({
        name,
        room,
        breakfast,
        stars: tier ? 5 - ['A', 'B', 'C', 'D'].indexOf(tier) : undefined,
      })),
    })),
  };
}

// Locate a quote against the redacted message but take its bytes only from the
// selected original. An ambiguous range goes back to the planner for review.
export function originalLetter(
  messages: SelectedMessage[],
  span: NonNullable<Response['letters']>[number],
) {
  const source = messages.find((m) => m.role === 'user' && m.id === span.id);
  if (!source) return;
  const safe = mask(source.text);
  const start = safe.indexOf(span.first),
    end = safe.lastIndexOf(span.last);
  if (
    start < 0 ||
    end < start ||
    safe.lastIndexOf(span.first) !== start ||
    safe.indexOf(span.last, start) !== end
  )
    return;
  const prefix = safe.slice(0, start),
    suffix = safe.slice(end + span.last.length);
  if (!source.text.startsWith(prefix) || !source.text.endsWith(suffix)) return;
  const raw = source.text.slice(
    prefix.length,
    source.text.length - suffix.length,
  );
  return mask(raw) === safe.slice(start, end + span.last.length)
    ? raw.trim()
    : undefined;
}

type ModelDay = z.infer<typeof modelDay>;
function mapDay(
  { departCity, endCity, transport, ...day }: ModelDay,
  common?: Common['daily'],
) {
  return {
    ...day,
    ...(departCity && { depart: departCity }),
    ...(endCity && { end: endCity }),
    ...(transport && {
      transport: transport.map(({ fromCity, toCity, name, mode, ...leg }) => ({
        ...leg,
        name: name || (leg.pickup ? '接机' : leg.dropoff ? '送机' : ''),
        mode:
          mode ??
          (common?.privateCar
            ? ('private_vehicle' as const)
            : ('other' as const)),
        from: fromCity ?? '',
        to: toCity ?? '',
      })),
    }),
  };
}
function updateDay(delta: ReturnType<typeof mapDay>, old?: Day) {
  const { hotels, ...parts } = delta;
  delete parts.city;
  delete parts.through;
  const next = {
    ...old,
    ...parts,
    hotels: hotels?.map((h) => hotelFields(h)) ?? old?.hotels,
  };
  if (delta.noStay) {
    next.overnight = delta.overnight ?? '';
    if (!hotels) next.hotels = [];
  } else if (hotels?.length || delta.overnight) {
    delete next.noStay;
  }
  if (old?.hotels.length === 1 && hotels?.length === 1) {
    const { name, tier, room, breakfast } = old.hotels[0];
    next.hotels = [{ name, tier, room, breakfast, ...hotelFields(hotels[0]) }];
  }
  return next;
}

export function readForm(
  result: Response,
  messages: SelectedMessage[],
  draft?: Fields,
) {
  const {
    days,
    daily,
    lodging,
    letters,
    questions = [],
    partial,
    ...facts
  } = result;
  const expanded = expandDays(
    days?.map((d) => mapDay(d, daily)) ?? [],
    facts.serviceDates ?? draft?.serviceDates,
  );
  if (partial)
    expanded.changes.push('部分内容的格式与表单不符，原文保留在所选消息中。');
  const originals = new Set<string>();
  if (letters) {
    for (const span of letters) {
      const quote = originalLetter(messages, span);
      if (quote) originals.add(quote);
      else
        expanded.changes.push(
          '无法确定客户来信的起止位置，请从所选消息中摘录原文。',
        );
    }
  }
  if (!messages.some((m) => m.role === 'user')) {
    delete facts.acquisitionSource;
    delete facts.contactChannel;
  }
  const values = fields.parse({
    ...facts,
    ...(days && {
      days: expanded.days.map((d) =>
        updateDay(
          d,
          draft?.days?.find((old) => old.number === d.number),
        ),
      ),
    }),
  });
  return {
    values,
    originals,
    daily,
    lodging,
    questions,
    changes: expanded.changes,
  };
}

// A common field is a compact representation of an explicit value, not an
// invitation to infer one from the summary, place name or transport label.
export function applyCommon(
  f: Fields,
  { daily, lodging }: Common,
  previous?: Fields,
  duration = f.serviceDates?.length || f.plannedDays,
) {
  if (duration && (daily?.city || daily?.guide || daily?.privateCar)) {
    const days = (f.days ??= []);
    const byNumber = new Map(days.map((d) => [d.number, d]));
    for (let number = 1; number <= duration; number++) {
      let d = byNumber.get(number);
      if (!d) {
        d = formDay.parse({ number });
        days.push(d);
      }
      const old = previous?.days?.find((day) => day.number === number);
      if (daily.city) {
        if (!d.depart || d.depart === old?.depart) d.depart = daily.city;
        if (!d.end || d.end === old?.end) d.end = daily.city;
      }
      if (daily.guide && (!d.guide || d.guide === old?.guide))
        d.guide = daily.guide;
    }
    days.sort((a, b) => a.number - b.number);
  }
  const hotel = lodging && hotelFields(lodging);
  if (hotel) {
    for (const day of f.days ?? []) {
      if (day.noStay) continue;
      if (day.hotels.length === 1) {
        const row = day.hotels[0];
        const old = previous?.days?.find((d) => d.number === day.number)
          ?.hotels[0];
        if (hotel.tier && (!row.tier || row.tier === old?.tier))
          row.tier = hotel.tier;
        if (hotel.room && (!row.room || row.room === old?.room))
          row.room = hotel.room;
        if (
          hotel.breakfast !== undefined &&
          (row.breakfast === undefined || row.breakfast === old?.breakfast)
        )
          row.breakfast = hotel.breakfast;
      }
    }
  }
  return hotel?.tier;
}
