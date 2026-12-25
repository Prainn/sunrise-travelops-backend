import { z } from 'zod';
import { mask, text } from './shared';

export const extractionPrompt = `逐段提取原文已给出的知识，不创作问题、追问、待办或补充答案。不同编号不得混用。只输出 {"rows":[{"i":0,"items":[]}]}，每个输入编号恰好一行，每行最多30项。
知识格式 {"kind":"knowledge","title":"主题","category":"分类","conditions":"原文中的适用条件或空串","evidence":"逐字摘录完整答案，含条件和例外"}。标题仅标明主题，不补结论。直接使用 evidence 作为正文，不输出改写。摘录以原文分句为边界，不能截断否定词、数值、单位或限定语。
按主题拆分，问答只留答案。保留对象、方向、单位、时间、例外和经验适用范围，不把案例说成通则。限制随知识保存，不另建核实项。不生成资源、留档或占位项。
只有提问、缺关键答案、未核实、过期、待补资料或不能从原文得出结论时跳过。没有可提取内容时 items 为空。同段其他独立且有依据的知识照常提取。未列护照不等于不能办理，不能推断肯定或否定答案。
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
  return /[?？]|(?:待核实?|待确认|待补充?|未核实?|未确认|未提供|不详|未知|无法确定|暂无答案)[。.!！]*$/u.test(
    value.trim(),
  );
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
  const original = mask(source);
  const items: {
    kind: 'knowledge' | 'question';
    title: string;
    body: string;
    evidence: string;
    category: string;
    conditions?: string;
  }[] = [];
  for (const value of parsed.data) {
    if (unresolved(value.title)) continue;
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
