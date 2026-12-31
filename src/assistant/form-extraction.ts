import { z } from 'zod';
import { expandDays } from './form-day-ranges';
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
export const intakePrompt = `把询盘资料录入 JSON。首次从 messages 提取，补充时只提取本轮 note 对已填表单 current 的变更。今天是 today。只记录事实，不设计路线，不提问。未知字段省略，姓名、联系方式和原信由系统保留。
先提取人数 pax，英文或中文写出的同行总人数也要转成整数。country 是明确给出的客源国家或地区，不能按语言或目的地猜测。acquisitionSource 是客人从哪里找到我们，contactChannel 是实际或指定的联系渠道 Email|WhatsApp|Website|WeChat|Referral。
startDate 为首日 YYYY-MM-DD，plannedDays 为服务天数，endDate 为连续服务末日，仅不连续时用 serviceDates 列出服务日期。有多次询价且未指定本次需求时 multipleTrips 为 true，明确后为 false。
目的地清单填 destinations，不按顺序拆分。只有明确指定了某日或时段在哪里才填 days。每一项必须先写 basis，逐字摘录本轮将时间与城市关联的原句，再填服务日序号 number、同城 city 或出发 departCity、途经数组 via、到达 endCity、住宿 overnight。同城多日可用 through 指定末日序号。没说住宿就不填。取消途经用 via:[]。撤回全部每日城市时 resetDays 填撤回原句。
最后填 requirements，只用中文写服务和偏好，总人数只写到 pax。更正时核对旧摘要，如有冲突或偏好变化，返回完整的最新摘要。
来信示例 “Two adults and one child. We'd like to visit Beijing and Xi'an with a guide.” → {"pax":3,"destinations":["北京","西安"],"requirements":"亲子出游，需要导游。"}
更正示例 “D4 苏州到上海，住上海。” → {"days":[{"basis":"D4 苏州到上海，住上海。","number":4,"departCity":"苏州","endCity":"上海","overnight":"上海"}]}`;

export type SelectedMessage = {
  id: number;
  role: 'user' | 'assistant';
  text: string;
};

// In guided intake the current form belongs to the input, not an example of
// prior model output. Only the selection flow sends a draft as an answer.
export function formHistory(
  messages: SelectedMessage[],
  corrections: string[],
  draft?: Fields,
  questionsBefore: Record<number, string[]> = {},
) {
  const history: DialogueTurn[] = [{ role: 'user', content: { messages } }];
  for (const [i, note] of corrections.entries()) {
    const latest = i === corrections.length - 1;
    const questions = questionsBefore[i];
    if ((latest && draft) || questions?.length) {
      const reply = {
        ...(latest && draft && modelDraft(draft)),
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
    requirements: true,
    plannedDays: true,
    startDate: true,
    serviceDates: true,
    pax: true,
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
    return '部分内容没有对应的填写位置，请对照所选消息核对。';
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
          ...new Set(extras.map((issue) => explainExtra(issue, input))),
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

export function modelDraft(f: Fields) {
  return {
    destinations: f.destinations,
    country: f.country,
    requirements: f.requirements,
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
