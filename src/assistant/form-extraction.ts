import { z } from 'zod';
import { expandDays } from './form-day-ranges';
import { updateDetails } from './form-details';
import { entryFields } from './form-entry';
import { activity, fields, formDay, label, type Fields } from './form-preview';
import { maskedSource } from './shared';
import type { DialogueTurn } from './models.service';

export const prompt = `任务：和计调一起填写询盘和行程。根据对话整理客户需求摘要，提取已知字段，以最新说明为准。有疑问直接问计调。
输入：messages 是按时间排列的所选聊天，user 为计调提供的资料，assistant 为助手的提问或草稿。姓名和联系方式由本地填写，hasCustomerName 表示已有称呼。最近的 assistant 含当前表单，note 是计调补充。更正时返回变更字段，按日序更新。
输出：中文 JSON，字段如下，未知可省略。
{
  contactChannel:Email|WhatsApp|Website|WeChat|Referral, acquisitionSource:获客来源,
  letters:[{id:客户原话所在的 user 消息序号, first:原话开头短句, last:原话结尾短句含落款}],
  country:客源国家或地区, pax:同行人数, startDate:首日 YYYY-MM-DD, plannedDays:行程天数, serviceDates:不连续服务日期数组,
  requirements:需求摘要, destinations:目的地城市名数组, title:行程名, hotelStars:客户要求的酒店星数,
  days:[{
    number:第几天, through:相同安排持续到第几天,
    city:所在城市, departCity:出发城市, via:途经城市数组, endCity:结束城市,
    overnight:住宿城市, noStay:当晚不住店, guide:导游语言,
    transport:[{name:交通名称, mode:private_vehicle|hsr|flight|other, fromCity:出发城市, toCity:到达城市, pickup:接机, dropoff:送机, order, fee}],
    visits:[{name:景点名称, order, description, fee, show}],
    hotels:[{name:酒店名称, stars:星数, room:房型及间数, breakfast:是否含早}],
    meals:[{slot:breakfast|lunch|dinner, name, fee}],
    services:[{name, description, fee, show}],
    internal:当天时刻及备注
  }],
  text:给计调的提问原文
}
order 是交通与游览共用的先后次序。fee 为费用状态 UNKNOWN、INCLUDED、EXCLUDED、OPTIONAL、SELF_PAY、RECOMMENDED。show 为是否对客展示。`;

type Day = z.infer<typeof formDay>;
export type SelectedMessage = {
  id: number;
  role: 'user' | 'assistant';
  text: string;
};

// Selected messages keep their original numbering for letter extraction.
// Keep one current form, in the same shape as the assistant's reply.
// Older questions stay paired with the notes that answered them.
export function formHistory(
  messages: SelectedMessage[],
  corrections: string[],
  draft: Fields,
  questionsBefore: Record<number, string[]> = {},
) {
  const history: DialogueTurn[] = [{ role: 'user', content: { messages } }];
  for (const [i, note] of corrections.entries()) {
    const latest = i === corrections.length - 1;
    const questions = questionsBefore[i];
    if (latest || questions?.length) {
      const reply = {
        ...(latest && modelDraft(draft)),
        ...(questions?.length && { text: questions.join('\n') }),
      };
      history.push({ role: 'assistant', content: present(reply) });
    }
    if (!latest) history.push({ role: 'user', content: { note } });
  }
  return history;
}

const starTiers = ['D', 'D', 'C', 'B', 'A'] as const;
const room = z.object({
  stars: z.int().min(1).max(5).optional(),
  room: label.optional(),
  breakfast: z.boolean().optional(),
});
// Defaults belong to newly created rows, not to the model's update.
const modelActivity = z.object({
  name: activity.shape.name.optional(),
  order: activity.shape.order,
  fee: activity.shape.fee.removeDefault().optional(),
  description: activity.shape.description.removeDefault().optional(),
  show: activity.shape.show.removeDefault().optional(),
});
const meal = formDay.shape.meals.removeDefault().element;
const modelMeal = z.object({
  slot: meal.shape.slot.optional(),
  name: label.optional(),
  fee: meal.shape.fee.removeDefault().optional(),
});
const transport = formDay.shape.transport.removeDefault().element;
const leg = z.object({
  order: transport.shape.order,
  fee: transport.shape.fee.removeDefault().optional(),
  pickup: transport.shape.pickup.removeDefault().optional(),
  dropoff: transport.shape.dropoff.removeDefault().optional(),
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
  meals: z.array(modelMeal).optional(),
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
    destinations: true,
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
  hotelStars: room.shape.stars,
  days: z.array(modelDay).max(365).optional(),
  text: entryFields.shape.text.optional(),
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
const fieldNames: Record<string, string> = {
  country: '国家或地区',
  requirements: '需求摘要',
  destinations: '目的地',
  plannedDays: '服务天数',
  startDate: '开始日期',
  serviceDates: '服务日期',
  pax: '人数',
  title: '行程名',
  acquisitionSource: '获客来源',
  contactChannel: '联系渠道',
  letters: '客户原信',
  id: '消息序号',
  first: '开头',
  last: '结尾',
  text: '助手提问',
  days: '行程',
  number: '日序',
  through: '结束日',
  city: '所在城市',
  departCity: '出发城市',
  via: '途经城市',
  endCity: '到达城市',
  overnight: '住宿城市',
  noStay: '当晚不住店',
  guide: '导游语言',
  internal: '内部备注',
  meals: '餐饮',
  slot: '餐次',
  transport: '交通',
  mode: '交通方式',
  fromCity: '出发城市',
  toCity: '到达城市',
  pickup: '接机',
  dropoff: '送机',
  order: '顺序',
  fee: '费用状态',
  name: '名称',
  visits: '景点',
  services: '服务',
  description: '介绍',
  show: '对客展示',
  hotels: '酒店',
  hotelStars: '酒店星级',
  stars: '星级',
  room: '房型',
  breakfast: '是否含早',
};

const dayKey = modelDay.pick({ number: true });
function formatIssue(
  { path }: z.core.$ZodIssue,
  input: Record<string, unknown>,
) {
  const parts: string[] = [];
  for (const [i, key] of path.entries()) {
    if (typeof key === 'number') {
      const rows = input.days;
      if (path[i - 1] === 'days' && Array.isArray(rows)) {
        const day = dayKey.safeParse(rows[key]);
        parts[parts.length - 1] = day.success
          ? '第 ' + day.data.number + ' 天'
          : '行程第 ' + (key + 1) + ' 行';
      } else {
        parts[parts.length - 1] += '第 ' + (key + 1) + ' 项';
      }
    } else parts.push(fieldNames[String(key)] ?? String(key));
  }
  return parts.join(' · ') + '格式不符，请核对。';
}

type FieldProblem = { path: PropertyKey[]; code: string };

// Compare keys literally. A model-provided key is never a path to write into
// the draft. Only the dev record can show an unbound value.
function extraFields(
  source: unknown,
  decoded: unknown,
  issues: FieldProblem[],
  path: PropertyKey[] = [],
) {
  if (
    !source ||
    !decoded ||
    typeof source !== 'object' ||
    typeof decoded !== 'object'
  )
    return;
  for (const [key, value] of Object.entries(source)) {
    const next = [...path, Array.isArray(source) ? Number(key) : key];
    if (Object.hasOwn(decoded, key)) {
      extraFields(
        value,
        (decoded as Record<string, unknown>)[key],
        issues,
        next,
      );
    } else if (!Array.isArray(value) || value.length) {
      const misplaced = !path.length && Object.hasOwn(modelDay.shape, key);
      issues.push({
        path: next,
        code: misplaced ? 'missing_day' : 'unmapped_field',
      });
    }
  }
}

function explainExtra(issue: FieldProblem, input: Record<string, unknown>) {
  const key = String(issue.path[0]);
  if (issue.code === 'unmapped_field')
    return (
      '「' +
      issue.path.join('.') +
      '」没有对应的表单字段，未填入。请对照原话核对。'
    );
  const value = input[key];
  const field = fieldNames[key];
  return Array.isArray(value)
    ? value.length +
        ' 项' +
        field +
        '还没填入行程。可在补充说明里写明各是哪一天。'
    : '有一处「' + field + '」没有对应日期，请核对逐日安排。';
}

// Decode independently so one malformed field never discards valid details or
// questions. A row without its required key is skipped, never given a guessed ID.
export function formDecoder(report?: (issues: FieldProblem[]) => void) {
  return z.record(z.string(), z.unknown()).transform((raw) => {
    const input = present(raw) as Record<string, unknown>;
    const parsed = response.safeParse(input);
    const errors = parsed.error?.issues ?? [];
    const formatIssues = errors.map((issue) => formatIssue(issue, input));
    const finish = (data: z.infer<typeof response>) => {
      const extras: FieldProblem[] = [];
      extraFields(input, data, extras);
      if (!errors.length && !extras.length) return data;
      report?.([...errors, ...extras]);
      return {
        ...data,
        formatIssues: [
          ...formatIssues,
          ...extras.map((issue) => explainExtra(issue, input)),
        ],
      };
    };
    if (parsed.success) return finish(parsed.data);
    for (const { path } of errors) {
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
    if (cleaned.success) return finish(cleaned.data);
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
    return finish(response.parse(input));
  });
}
export const modelFields = formDecoder();
type Response = z.infer<typeof response> & { formatIssues?: string[] };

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

// Compare quoted spans across line wraps. Offsets refer to the unchanged
// masked source, so the stored email keeps its original line breaks.
function quoteIndex(value: string) {
  const chars: string[] = [];
  const offsets: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const char = value[i].trim() ? value[i] : ' ';
    if (char === ' ' && chars.at(-1) === ' ') continue;
    offsets.push(i);
    chars.push(char);
  }
  offsets.push(value.length);
  return { text: chars.join(''), offsets };
}

// Locate a quote against the redacted message but take its bytes only from the
// selected original. An ambiguous range goes back to the planner for review.
function locateLetter(
  messages: SelectedMessage[],
  span: NonNullable<Response['letters']>[number],
) {
  const source = messages.find((m) => m.role === 'user' && m.id === span.id);
  if (!source) return;
  const { text: safe, originalOffset } = maskedSource(source.text);
  const { text, offsets } = quoteIndex(safe);
  const first = quoteIndex(span.first).text;
  const last = quoteIndex(span.last).text;
  const start = text.indexOf(first),
    end = text.lastIndexOf(last);
  if (
    start < 0 ||
    end < start ||
    text.lastIndexOf(first) !== start ||
    text.indexOf(last, start) !== end
  )
    return;
  const from = originalOffset(offsets[start]);
  const to = originalOffset(offsets[end + last.length]);
  if (from === undefined || to === undefined || from >= to) return;
  return {
    id: span.id,
    start: from,
    end: to,
    value: source.text.slice(from, to).trim(),
  };
}

export function originalLetter(...args: Parameters<typeof locateLetter>) {
  return locateLetter(...args)?.value;
}

type ModelDay = z.infer<typeof modelDay>;
function mapDay({ departCity, endCity, transport, ...day }: ModelDay) {
  return {
    ...day,
    ...(departCity && { depart: departCity }),
    ...(endCity && { end: endCity }),
    ...(transport && {
      transport: transport.map(({ fromCity, toCity, ...leg }) => ({
        ...leg,
        ...(fromCity && { from: fromCity }),
        ...(toCity && { to: toCity }),
      })),
    }),
  };
}

function updateDay(
  delta: ReturnType<typeof mapDay>,
  old: Day | undefined,
  changes: string[],
) {
  const { hotels, transport, visits, meals, services, ...parts } = delta;
  delete parts.city;
  delete parts.through;
  const unresolved = (group: string) => (index: number) => {
    changes.push(
      'D' +
        parts.number +
        ' ' +
        fieldNames[group] +
        '第 ' +
        (index + 1) +
        ' 项无法确定对应的明细，请在表单里核对。',
    );
  };
  function named(group: 'visits' | 'services', rows: typeof visits) {
    return updateDetails(
      group,
      old?.[group] ?? [],
      rows,
      unresolved(group),
    ).filter((row, index) => {
      if (row.name) return true;
      unresolved(group)(index);
      return false;
    });
  }
  return {
    ...old,
    ...parts,
    transport: updateDetails(
      'transport',
      old?.transport ?? [],
      transport,
      unresolved('transport'),
    ).map((leg) => ({
      ...leg,
      name: leg.name ?? (leg.pickup ? '接机' : leg.dropoff ? '送机' : ''),
      mode: leg.mode ?? 'other',
    })),
    visits: named('visits', visits),
    services: named('services', services),
    meals: updateDetails(
      'meals',
      old?.meals ?? [],
      meals,
      unresolved('meals'),
    ).flatMap((meal, index) => {
      if (meal.slot) return [{ ...meal, name: meal.name ?? '' }];
      unresolved('meals')(index);
      return [];
    }),
    hotels: updateDetails(
      'hotels',
      old?.hotels ?? [],
      hotels?.map(hotelFields),
      unresolved('hotels'),
    ).map((h) => {
      if (
        h.refId &&
        !old?.hotels.some(
          (r) => r.refId === h.refId && r.name === h.name && r.tier === h.tier,
        )
      ) {
        const { name, room, tier, breakfast } = h;
        return { name, room, tier, breakfast };
      }
      return h;
    }),
  };
}

export function readForm(
  result: Response,
  messages: SelectedMessage[],
  draft?: Fields,
) {
  const { days, hotelStars, letters, text, formatIssues, ...facts } = result;
  const expanded = expandDays(
    days?.map(mapDay) ?? [],
    facts.serviceDates ?? draft?.serviceDates,
  );
  if (formatIssues) expanded.changes.push(...formatIssues);
  const originals = new Set<string>();
  const spans: NonNullable<ReturnType<typeof locateLetter>>[] = [];
  let overlap = false;
  if (letters) {
    for (const span of letters) {
      const quote = locateLetter(messages, span);
      if (quote) {
        if (originals.has(quote.value)) continue;
        if (
          spans.some(
            (s) =>
              s.id === quote.id && s.start < quote.end && quote.start < s.end,
          )
        )
          overlap = true;
        originals.add(quote.value);
        spans.push(quote);
      } else
        expanded.changes.push(
          draft?.originalMessage
            ? '这次没找到完整的来信片段，已保留原来填写的客户原话。'
            : '没找到完整的来信片段，可从所选消息中摘录原文。',
        );
    }
  }
  if (overlap) {
    originals.clear();
    expanded.changes.push('引用的来信片段有重叠，未自动拼接。请核对客户原话。');
  }
  if (!messages.some((m) => m.role === 'user')) {
    delete facts.acquisitionSource;
    delete facts.contactChannel;
  }
  const updated = new Map<number, Day>();
  for (const delta of expanded.days) {
    const previous =
      updated.get(delta.number) ??
      draft?.days?.find((d) => d.number === delta.number);
    updated.set(
      delta.number,
      formDay.parse(updateDay(delta, previous, expanded.changes)),
    );
  }
  const values = fields.parse({
    ...facts,
    ...(days && { days: [...updated.values()] }),
  });
  return {
    values,
    originals,
    letterOptions: overlap
      ? spans.map(({ id, start, end }) => ({ id, start, end }))
      : undefined,
    tier: hotelStars ? starTiers[hotelStars - 1] : undefined,
    questions: text ? [text] : [],
    changes: expanded.changes,
  };
}
