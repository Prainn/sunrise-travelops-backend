import { z } from 'zod';
import { expandDays } from './form-day-ranges';
import {
  mergePreferences,
  preferenceText,
  preferences,
  topicNames,
  type PreferenceParts,
} from './intake-summary';
import {
  editedFields,
  fields,
  formDay,
  label,
  type Fields,
} from './form-preview';
import { maskedSource } from './shared';
import type { DialogueTurn } from './models.service';

const businessFields = `  contactChannel:Email|WhatsApp|Website|WeChat|Referral, acquisitionSource:获客来源,
  country:客源国家或地区, pax:同行人数, startDate:首日 YYYY-MM-DD, plannedDays:行程天数, serviceDates:不连续服务日期数组,
  requirements:需求摘要, destinations:目的地城市名数组,
  days:[{number:第几个服务日, through:同一城市持续到第几个服务日, city:同城时的城市,
    departCity:出发城市, via:途经城市数组, endCity:到达城市, overnight:住宿城市}],
`;
export const prompt = `任务：根据所选对话填写询盘和每天的城市，把客户要求整理到需求摘要。以最新说明为准，有疑问直接问计调。
输入：messages 是按时间排列的所选聊天，user 为计调提供的资料，assistant 为助手的提问或草稿。姓名和联系方式由本地填写，hasCustomerName 表示已有称呼，inquiry 是所选询盘的服务日。最近的 assistant 含当前表单，note 是计调补充。更正时返回变更字段，按日序更新。
输出：中文 JSON，字段如下，未知可省略。
{
${businessFields}  letters:[{id:客户原话所在的 user 消息序号, first:原话开头短句, last:原话结尾短句含落款}],
  text:给计调的提问原文
}`;
export function intakeInstruction(correction: boolean, hasFreeText = false) {
  const task = correction
    ? '本次补充用于修改询盘。已填资料只作参考。只输出补充引起的变更，未改的字段和日期一律省略。上次提问可帮助理解简短答复。'
    : '将本次来信或计调描述录入一张新询盘。按原文填写有依据的字段，未知省略。';
  return `${task}
返回 JSON 对象，只允许以下字段。不得重复输入结构，不提问、不设计路线。
pax 是明确的同行总人数，文字人数转整数，没有人数就省略（如只提到家庭）。country 客源国家或地区中文名，只能填一个。没有客源地省略此键，不填“未提及”。多个未指明主客源时省略，保留在摘要。不得按语言或目的地推断。
contactChannel 实际或指定联系渠道 Email|WhatsApp|Website|WeChat|Referral，acquisitionSource 是客户明确说明的获客途径（如朋友推荐、网站），用中文。不能从联系渠道推断获客来源。
plannedDays 必须填已确定的服务天数，一周是7天，非确数或范围只记摘要。原文指定了具体哪一天，才能填连续日期 startDate 首日 YYYY-MM-DD、endDate 末日。只有明确分开的服务日才填 serviceDates 数组，起止日期绝不能填进数组。只说月份或季节则不填任何日期，把时间意向留在摘要，禁止猜月初。multipleTrips 多次询价且未明确本次需求才为 true，已指定为 false。
destinations 是客户明确要去的服务城市中文名数组。只说省份或景点时写入摘要。仅列目的地时绝不能填 days。
${correction ? '未改变目的地范围时省略 destinations。' : '首次录入必须单独提取来信中明确列出的服务城市，按首次出现顺序去重写入 destinations。即使客户用每日接送路线描述这些城市，也要同时输出 destinations 和 days。不得添加未提及的城市。'}
days 仅收本次资料明确给出日序、日期或全程停留的城市，每条必填 basis（本次原句，逐字摘录、不翻译）和 number（服务日序号）。日期不等于日序，起点不明时不推算日序。同城用 city，可用 through 标末日序号。跨城用 departCity、via 数组、endCity。明确住宿才填 overnight。撤销途经用 via:[]。撤回全部逐日安排时用 resetDays 填本次原句。
requirements 按类别摘录客户明确的偏好，只用这些键：${topicNames}。值用简短的中文词组，不加句号，未提及的键省略。每个键只写本类偏好。示例 {"requirements":{"司机":"日语司机","导游":"法语导游","酒店":"酒店自理","饮食":"一人忌海鲜","服务范围":"间隔日不服务"}}。示例仅说明格式。
儿童年龄写入随行人员。保留饮食、无障碍、行李等细节。用车只写车辆要求，司机语言写入司机。服务范围只写服务限制，不填天数、日期和路线。酒店只写谁订、房型等。回复方式须有主动要求。时间意向只放未确定具体日期的月份、季节、天数范围。地点意向只放无法填入城市的省份或景点。
城市清单、路线、每晚住哪里、具体服务日期、总人数仅放在各自字段。任何类别都不记录“尚未确定”或“保持不变”等状态。仅改上述字段或来源等时省略整个 requirements。
${correction ? (hasFreeText ? '已填摘要是手写文本，需求有变时请按类别返回全部需求，保留未变内容。' : '需求有变时只返回变更类别的完整新内容，未改的由系统保留。例如只改司机语言时返回 {"requirements":{"司机":"中文司机"}}。') : '所有需求必须来自本次资料。'}
所有城市用中文。跨城输出示例 {"days":[{"basis":"次日苏州到上海，住上海","number":2,"departCity":"苏州","endCity":"上海","overnight":"上海"}]}。
`.trim();
}

export type SelectedMessage = {
  id: number;
  role: 'user' | 'assistant';
  text: string;
};

// Only the selection flow sends a draft in chat history. Keep the older
// questions paired with their replies and the current draft in one place.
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

const modelDay = z.object({
  number: formDay.shape.number,
  basis: z.string().trim().max(500).optional(),
  through: formDay.shape.number.optional(),
  city: label.optional(),
  departCity: label.optional(),
  via: formDay.shape.via.removeDefault().optional(),
  endCity: label.optional(),
  overnight: label.optional(),
});

// Only typed business fields can cross from the model into the form. Unknown
// output keys are ignored; IDs, personal data and review flags have no binding.
const response = z.object({
  ...fields.pick({
    country: true,
    plannedDays: true,
    startDate: true,
    serviceDates: true,
    pax: true,
    acquisitionSource: true,
    destinations: true,
  }).shape,
  // Flash may return a list of preferences. Keep rawReply intact and validate
  // the complete joined string against the same limit as the editable field.
  requirements: z
    .union([
      z.string(),
      z
        .array(z.string().trim().min(1))
        .min(1)
        .max(365)
        .transform((items) => items.join('；')),
    ])
    .pipe(fields.shape.requirements.unwrap())
    .optional(),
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
  days: z.array(modelDay).max(365).optional(),
  resetDays: z.string().trim().max(500).optional(),
  text: z.string().optional(),
  endDate: z.iso.date().optional(),
  multipleTrips: z.boolean().optional(),
});

// Blank model fields are omissions. Empty lists can clear a selection.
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
  acquisitionSource: '获客来源',
  contactChannel: '联系渠道',
  letters: '客户原信',
  id: '消息序号',
  first: '开头',
  last: '结尾',
  endDate: '服务末日',
  multipleTrips: '多次询价',
  text: '助手提问',
  days: '行程',
  basis: '每日城市依据',
  resetDays: '撤回每日城市的说明',
  number: '日序',
  through: '结束日',
  city: '所在城市',
  departCity: '出发城市',
  via: '途经城市',
  endCity: '到达城市',
  overnight: '住宿城市',
  customerName: '客户称呼',
  contactInfo: '联系方式',
  title: '行程标题',
  budget: '预算',
  guide: '导游',
  transport: '用车',
  hotelStars: '酒店星级',
  hotels: '酒店',
  meals: '餐食',
  visits: '景点',
  services: '服务',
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
    // Only this exact top-level response-format marker is non-business data.
    if (!path.length && key === 'type' && value === 'json_object') continue;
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

// Show recognised field labels once. Never render an arbitrary model key or value.
function explainExtras(issues: FieldProblem[], input: Record<string, unknown>) {
  const labels = new Set<string>();
  const messages = new Set<string>();
  let unmapped = false;
  for (const issue of issues) {
    if (issue.code === 'unmapped_field') {
      unmapped = true;
      const label = fieldNames[String(issue.path.at(-1))];
      if (typeof label === 'string') labels.add(label);
    } else messages.add(explainExtra(issue, input));
  }
  if (unmapped)
    messages.add(
      labels.size
        ? '请对照原文核对「' + [...labels].join('、') + '」，有内容未能填入。'
        : '部分内容没有对应的填写位置，请对照所选消息核对。',
    );
  return messages;
}

function explainExtra(issue: FieldProblem, input: Record<string, unknown>) {
  const key = String(issue.path[0]);
  const value = input[key];
  const field = fieldNames[key];
  return Array.isArray(value)
    ? value.length +
        ' 项' +
        field +
        '还没填入行程。可在补充说明里写明各是哪一天。'
    : '有一处「' + field + '」没有对应日期，请核对每日城市。';
}

// Decode independently so one malformed field never discards valid details or
// questions. A row without its required key is skipped, never given a guessed ID.
export function formDecoder(
  report?: (issues: FieldProblem[]) => void,
  prior?: PreferenceParts,
  current = '',
) {
  return z.record(z.string(), z.unknown()).transform((raw) => {
    const input = present(raw) as Record<string, unknown>;
    if (
      prior &&
      typeof input.country === 'string' &&
      /^(?:未提及|未说明|未知|不详|unknown)$/iu.test(input.country.trim())
    )
      delete input.country;
    // Only the guided form requests topic changes. Validate the joined
    // result with the same length limit as a manual edit.
    let topics: PreferenceParts | undefined;
    if (
      prior &&
      input.requirements &&
      typeof input.requirements === 'object' &&
      !Array.isArray(input.requirements)
    ) {
      const patch = preferences.safeParse(input.requirements);
      if (patch.success) {
        if (Object.keys(patch.data).length) {
          topics = mergePreferences(prior, patch.data, current);
          input.requirements = preferenceText(topics);
        } else delete input.requirements;
      }
    }
    const parsed = response.safeParse(input);
    const errors = parsed.error?.issues ?? [];
    const formatIssues = errors.map((issue) => formatIssue(issue, input));
    const finish = (data: z.infer<typeof response>) => {
      const extras: FieldProblem[] = [];
      extraFields(input, data, extras);
      const invalid = errors.length || extras.length;
      if (invalid) report?.([...errors, ...extras]);
      return {
        ...data,
        ...(data.requirements && topics && { preferenceParts: topics }),
        ...(invalid && {
          formatIssues: [...formatIssues, ...explainExtras(extras, input)],
        }),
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

export function modelDraft(f: Fields, parts?: PreferenceParts) {
  return {
    destinations: f.destinations,
    country: f.country,
    requirements: parts ?? f.requirements,
    plannedDays: f.plannedDays,
    startDate: f.startDate,
    serviceDates: f.serviceDates,
    pax: f.pax,
    contactChannel: f.contactChannel,
    acquisitionSource: f.acquisitionSource,
    days: f.days?.map(({ number, depart, via, end, overnight }) => ({
      number,
      departCity: depart,
      via,
      endCity: end,
      overnight,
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

// A destination list is not a day plan. A correction may cite only the new
// note, never an older draft, an assistant question or a previous message.
export function intakeChanges(result: Response, current: string) {
  const source = quoteIndex(current).text;
  const quoted = (basis?: string) =>
    !!basis && source.includes(quoteIndex(basis).text);
  const missed: number[] = [];
  const days = result.days?.filter((row) => {
    if (quoted(row.basis)) return true;
    for (let i = row.number; i <= (row.through ?? row.number); i++)
      missed.push(i);
    return false;
  });
  const reset = quoted(result.resetDays);
  return {
    reset,
    missed,
    missedReset: !!result.resetDays && !reset,
    reply: { ...result, letters: undefined, days },
  };
}

export function readForm(
  result: Response,
  messages: SelectedMessage[],
  draft?: Fields,
  inquiryDates?: Fields['serviceDates'],
) {
  const {
    days,
    letters,
    text,
    formatIssues,
    endDate,
    multipleTrips,
    ...facts
  } = result;
  delete facts.resetDays;
  const expanded = expandDays(
    days?.map(
      ({ departCity, endCity, number, through, city, via, overnight }) => ({
        number,
        ...(through && { through }),
        ...(city && { city }),
        ...(via && { via }),
        ...(overnight && { overnight }),
        ...(departCity && { depart: departCity }),
        ...(endCity && { end: endCity }),
      }),
    ) ?? [],
    inquiryDates !== undefined
      ? inquiryDates
      : (facts.serviceDates ?? draft?.serviceDates)?.slice().sort(),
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
  const values = editedFields(draft ?? {}, {
    ...facts,
    days:
      days &&
      expanded.days.map(({ number, depart, end, via, overnight }) => ({
        number,
        depart,
        end,
        via,
        overnight,
      })),
  });
  const letter = [...originals].join('\n\n');
  // An existing excerpt may be intentional. Offer new source ranges for review
  // without changing the planner's selection.
  const alternative =
    letter && draft?.originalMessage && letter !== draft.originalMessage;
  return {
    values,
    endDate,
    multipleTrips,
    originals,
    letter,
    letterOptions:
      overlap || alternative
        ? spans.map(({ id, start, end }) => ({ id, start, end }))
        : undefined,
    questions: text ? [text] : [],
    changes: expanded.changes,
  };
}
