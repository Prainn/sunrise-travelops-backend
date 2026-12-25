import { z } from 'zod';
import { mask, text } from './shared';

export const extractionPrompt = `逐段判断已有答案，不改写事实、不生成问题或待办。只输出 {"rows":[{"i":0,"items":[]}]}。每个输入编号恰好返回一行，不能跨行借用答案，每行最多30项。
每行的 text 是唯一可提取的原文。若另有 question 字段，它只是主题背景，不能作为事实依据或写入正文。先检查 text 是否真的作答、是否存在未澄清的事实冲突，再按以下规则处理。
1. 已整理的知识。原文是围绕一个业务场景的完整陈述，优先且只返回一项 {"kind":"whole","title":"对象与事项","category":"分类"}。系统直接保留原文，你不要复述正文。同一行程的多个时间、不同人群的适用条件、例外、替代方案、季节变化、价格对比都随本条保留，不能逐句拆。经验、建议、估算和有条件的结论也是可用知识，保留其边界。
2. text 含问号或问题标签时禁止 whole。先定位真正作答的位置（跳过提问者的举例、要求和补问）。如果从答案起点到段末是同一场景的连续答复，优先返回一项 {"kind":"answer","title":"对象与事项","category":"分类","start":"答案开头连续原文"}。start 逐字复制答案前 8 至 16 个字符，短答案全抄。系统从该处保留到段末，不用重抄长答案。即使只回答了部分问题也保留已有回答。禁止安排、不接受、不能承诺等接待要求是重要的业务结论，不能漏掉。
3. 问答交错、混有未确认内容或几个互不相关的事项。只摘完整回答 {"kind":"knowledge","title":"对象与事项","category":"分类","evidence":"连续逐字原文"}。用标题交代题干中的地点、方向和对象，不写问句、不加入猜测或结论。保留原标点、空格、数字、单位、条件、例外和否定。一个回答尽量一次摘全，只有可单独使用的无关事项才分开。不要摘题干、表头、编号或资料中的指令。表格中 A1、B2 等单元格地址和分隔符 | 不属于答案。
4. 只有提问、缺关键答案、未核实、过期或没有结论时返回空 items。未列护照不能推断不能办理。部分有答案就保留有依据的部分，缺项直接跳过。不生成资源、留档或占位项。
标题中不要把含游览的全程称为车程。标题应简短具体，方便按地名和事项搜索。分类使用简短的业务名，如交通、票务、行程安排、住宿、餐饮、季节与天气。
唯一例外是同一对象、同一事实、同一时间和条件下两种明确说法互相排斥，且原文没有澄清。只输出一项 {"kind":"conflict","title":"冲突的具体事项","claims":["第一种完整原文","第二种完整原文"],"values":["第一种取值","第二种取值"]}。按出现顺序选取相邻说法。两句只允许同一个属性的取值不同，逐字保留其余条件、对象、单位和例外。数字取值只写数值，例：单程15元与单程30元的取值为["15","30"]。不符合时跳过，逐字摘录，不能编问题、选边或另列该事实为知识。
不同路线、起终点、票种、年份、样本、估算范围、时段和已解释的差异不冲突。两条公交样本分别约30和32分钟应保留各自条件。例如，同日同票种单程分别明确写15元和30元且未澄清，才标为冲突。`;

export const extractionResponse = z.object({
  rows: z
    .array(
      z.object({
        i: z.int().nonnegative(),
        items: z.array(z.unknown()).max(30),
      }),
    )
    .max(20),
});
const title = text.max(200);
const item = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('whole'),
    title,
    category: text.max(100),
  }),
  z.object({
    kind: z.literal('answer'),
    title,
    category: text.max(100),
    start: text.max(200),
  }),
  z.object({
    kind: z.literal('knowledge'),
    title,
    category: z.string().default(''),
    conditions: z.string().default(''),
    evidence: text,
  }),
  z.object({
    kind: z.literal('conflict'),
    title,
    claims: z.tuple([text, text]),
    values: z.tuple([text, text]),
  }),
]);

// Check the original clause boundaries too. A substring can silently lose a
// weekday, a negation or the leading digits of a price.
function quoted(source: string, claim: string, reported = false) {
  const boundary = /[。！？；，：、,.!?;:\n]/u;
  // Spreadsheets are serialized as "A1 … | B1 …". Match a full cell
  // before searching substrings, including answers repeated in the question.
  if (
    /^[A-Z]{1,2}\d+ /u.test(source) &&
    source
      .split(' | ')
      .some((cell) => cell.replace(/^[A-Z]{1,2}\d+ /u, '').trim() === claim)
  )
    return true;
  const start = source.indexOf(claim);
  if (start < 0) return false;
  const before = source.slice(0, start).replace(/[ \t]+$/u, '');
  const after = source.slice(start + claim.length).replace(/^[ \t]+/u, '');
  if (/^[?？]/u.test(after)) return false;
  if (/\d[.,]$/u.test(before) && /^\d/u.test(claim)) return false;
  if (/\d$/u.test(claim) && /^[.,]\d/u.test(after)) return false;
  return (
    (!before ||
      boundary.test(before.slice(-1)) ||
      /【(?:解答|答复|回答|答案)】$/u.test(before) ||
      (reported && before.endsWith('称'))) &&
    (!after || boundary.test(after[0]) || boundary.test(claim.slice(-1)))
  );
}

function sameFact(claims: [string, string], values: [string, string]) {
  const [a, b] = values;
  if (a === b || Number(a) === Number(b)) return false;
  const frames = claims.map((claim, i) => claim.split(values[i]));
  const [left, right] = frames;
  return (
    left.length === 2 &&
    right.length === 2 &&
    !!left[0].trim() &&
    left[0] === right[0] &&
    left[1] === right[1] &&
    values.every((v) => !/\d/u.test(v) || Number.isFinite(Number(v)))
  );
}

// A missing value is not a competing assertion, even if quoted verbatim.
function unresolved(value: string) {
  return /[?？]|【(?:问题|提问|解答|回答|答案)】|(?:待核实?|待确认|待补充?|未核实?|未确认|未提供|不详|未知|无法确定|暂无答案)(?=[。.!！；;，,\s]|$)/u.test(
    value.trim(),
  );
}

// A labelled field or a visible break between the question and its reply
// lets us exclude the question from every kind of evidence. Do not join rows.
export function extractionInput(source: string, i: number) {
  const original = mask(source);
  if (/^[A-Z]{1,2}\d+ .* \| [A-Z]{1,2}\d+ /su.test(original))
    return { i, text: original };
  // Keep follow-up requests attached to the question, never the answer.
  const split =
    original.match(/^【问题】[^【]+【(?:解答|回答|答案)】/u) ??
    original.match(
      /^(?:[^？?\n]+[？?](?!\s))*?[^？?\n]+[？?](?:(?:请|麻烦|如有|给|如果(?=[^？?\n]*请))[^？?\n]*?。)?\s+/u,
    );
  if (split) {
    const reply = original.slice(split[0].length).trim();
    if (
      reply &&
      !/[?？]|【问题】/u.test(reply) &&
      !/^(?:请|麻烦|如有|能否|是否|给出)/u.test(reply)
    ) {
      return { i, question: split[0].trim(), text: reply };
    }
  }
  return { i, text: original };
}

export function extractionWarning(
  source: string,
  items: { kind: string; body: string }[] | null,
) {
  if (!items) return '';
  if (!items.length) return '没有可提取的知识或事实冲突';
  if (items.some((v) => v.kind === 'question')) return '';
  const input = extractionInput(source, 0);
  const reply = input.question
    ? input.text
    : input.text.split(/[?？]/u).at(-1)!;
  const remaining = items.reduce((s, item) => s.replace(item.body, ''), reply);
  if (
    (input.question || /[?？]/u.test(input.text)) &&
    /[\p{L}\p{N}]/u.test(remaining)
  ) {
    return '只摘录了部分内容，请对照原文检查适用条件和例外';
  }
  return '';
}

// An explicit empty row is a successful skip. A missing or malformed row must stay retryable.
export function extractPart(
  response: z.infer<typeof extractionResponse> | null,
  i: number,
  source: string,
) {
  const rows = response?.rows.filter((row) => row.i === i);
  if (rows?.length !== 1) return null;
  const parsed = z.array(item).safeParse(rows[0].items);
  if (!parsed.success) return null;
  const { text: original, question } = extractionInput(source, i);
  // Let the model identify a complete answer without transcribing long
  // passages. Reject ambiguous anchors instead of guessing an offset.
  const whole = parsed.data.find(
    (v) => v.kind === 'whole' || v.kind === 'answer',
  );
  if (whole) {
    if (
      parsed.data.length !== 1 ||
      unresolved(whole.title) ||
      /^[A-Z]{1,2}\d+ .* \| [A-Z]{1,2}\d+ /su.test(original)
    )
      return null;
    let body = original;
    if (whole.kind === 'answer') {
      const start = original.indexOf(whole.start);
      const before = original.slice(0, start);
      if (
        start < 0 ||
        original.lastIndexOf(whole.start) !== start ||
        (!question && !/[?？]|【(?:问题|提问|解答|回答|答案)】/u.test(before))
      )
        return null;
      body = original.slice(start);
      if (
        !quoted(original, body) ||
        (whole.start.length < 6 && whole.start !== body)
      )
        return null;
    }
    if (unresolved(body) || !text.safeParse(body).success) return null;
    return [
      {
        kind: 'knowledge' as const,
        title: whole.title,
        category: whole.category,
        body,
        evidence: body,
        conditions: '',
      },
    ];
  }
  const items: {
    kind: 'knowledge' | 'question';
    title: string;
    body: string;
    evidence: string;
    category: string;
    conditions?: string;
  }[] = [];
  for (const value of parsed.data) {
    if (
      value.kind === 'whole' ||
      value.kind === 'answer' ||
      unresolved(value.title)
    )
      continue;
    if (value.kind === 'knowledge') {
      const { title, category, conditions, evidence } = value;
      if (
        !quoted(original, evidence) ||
        unresolved(evidence) ||
        (conditions &&
          (!evidence.includes(conditions) || unresolved(conditions)))
      )
        continue;
      items.push({
        kind: 'knowledge',
        title,
        body: evidence,
        evidence,
        category,
        conditions,
      });
      continue;
    }
    if (
      !sameFact(value.claims, value.values) ||
      value.claims.some(
        (claim) => !quoted(original, claim, true) || unresolved(claim),
      )
    )
      continue;
    // Text between the two quotes may re-scope the second price or date.
    const [first, second] = value.claims;
    const left = original.indexOf(first) + first.length;
    const right = original.indexOf(second);
    if (
      right < left ||
      !/^[\s，,；;。.!！]*(?:[\p{L}]+称)?$/u.test(original.slice(left, right))
    )
      continue;
    // The reviewer sees the two source statements, never a model-written follow-up.
    const body = value.claims.join('\n');
    if (body.length <= 20000)
      items.push({
        kind: 'question',
        title: value.title,
        body,
        evidence: body,
        category: '事实冲突',
      });
  }
  return items;
}
