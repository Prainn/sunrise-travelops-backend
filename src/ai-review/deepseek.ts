import { ConfigService } from '@nestjs/config';
import { billingKey } from './billing-key';
import { Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { callContext, measured } from './call-meter';
import { Injectable } from '@nestjs/common';
import type { Model } from './review.dto';
// CNY per million tokens at off-peak rates: cache hit, cache miss, output.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
const CNY_RATES_PER_MILLION = {
  'deepseek-flash': [0.02, 1, 4],
  'deepseek-v4-pro': [0.15, 4.5, 13.5],
} as const;
interface ProviderResponse {
  choices?: { finish_reason: string; message?: { content?: string } }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
  };
}
export function reviewUsage(
  model: Model,
  usage: ProviderResponse['usage'],
  at: Date,
) {
  if (
    !usage ||
    ![usage.prompt_tokens, usage.completion_tokens, usage.total_tokens].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    )
  )
    return null;
  const [hit, miss, out] = CNY_RATES_PER_MILLION[model],
    hour = at.getUTCHours(),
    day = at.getUTCDay();
  const possiblePeak =
    day > 0 && day < 6 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
  const rawHit =
    usage.prompt_cache_hit_tokens ??
    (usage.prompt_cache_miss_tokens === undefined
      ? null
      : usage.prompt_tokens - usage.prompt_cache_miss_tokens);
  const hitCount =
    rawHit !== null &&
    Number.isSafeInteger(rawHit) &&
    rawHit >= 0 &&
    rawHit <= usage.prompt_tokens
      ? rawHit
      : null;
  const missCount = hitCount === null ? null : usage.prompt_tokens - hitCount;
  const cost =
    hitCount === null || missCount === null
      ? null
      : (hitCount * hit + missCount * miss + usage.completion_tokens * out) /
        1e6;
  return {
    input: usage.prompt_tokens,
    output: usage.completion_tokens,
    total: usage.total_tokens,
    cacheHit: hitCount,
    cacheMiss: missCount,
    currency: 'CNY',
    estimatedCost:
      cost === null ? null : Number((cost * (possiblePeak ? 2 : 1)).toFixed(9)),
    rateBasis: possiblePeak ? '工作日高峰估算，法定节假日按半价' : '非高峰估算',
    unitRatesPerMillion: [hit, miss, out].map(
      (n) => n * (possiblePeak ? 2 : 1),
    ),
  };
}
type Usage = ReturnType<typeof reviewUsage>;

export function languageUsage(generation: Usage, review: Usage) {
  if (!generation || !review) return generation ?? review;
  const sameRates = generation.rateBasis === review.rateBasis;
  const sum = (a: number | null, b: number | null) =>
    a === null || b === null ? null : a + b;
  const cost = sum(generation.estimatedCost, review.estimatedCost);
  return {
    ...generation,
    input: generation.input + review.input,
    output: generation.output + review.output,
    total: generation.total + review.total,
    cacheHit: sum(generation.cacheHit, review.cacheHit),
    cacheMiss: sum(generation.cacheMiss, review.cacheMiss),
    estimatedCost: cost === null ? null : Number(cost.toFixed(9)),
    rateBasis: sameRates ? generation.rateBasis : '生成与复核按各自时段估算',
    unitRatesPerMillion: sameRates ? generation.unitRatesPerMillion : [],
  };
}

export class ReviewFailure extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
  }
}
@Injectable()
export class DeepSeek {
  constructor(
    @Optional() private db?: DataSource,
    @Optional() private config?: ConfigService,
  ) {}
  complete(...args: Parameters<DeepSeek['request']>) {
    const c = callContext.getStore();
    return measured(
      this.db,
      args[1],
      c
        ? {
            ...c,
            step:
              c.step ?? (args[4] === 'language-review' ? 'review' : 'generate'),
          }
        : undefined,
      () => this.request(...args),
      this.config ? billingKey(this.config, 'deepseek', args[0]) : undefined,
    );
  }
  private async request(
    apiKey: string,
    model: Model,
    system: string,
    input: string,
    probe:
      | boolean
      | 'language'
      | 'language-review'
      | 'suggestion'
      | 'translation' = false,
    signal?: AbortSignal,
    history: readonly { role: 'user' | 'assistant'; content: string }[] = [],
  ) {
    const at = new Date();
    let response: Response;
    try {
      response = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        redirect: 'error',
        signal:
          signal ??
          AbortSignal.timeout(
            probe === 'suggestion'
              ? 8000
              : probe === 'translation' || probe === 'language-review'
                ? 45000
                : probe === 'language'
                  ? 120_000
                  : probe
                    ? 30_000
                    : 480_000,
          ),
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer ' + apiKey,
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: system },
            ...history,
            { role: 'user', content: input },
          ],
          ...(typeof probe === 'string'
            ? {
                thinking: { type: 'disabled' },
                response_format: { type: 'json_object' },
                max_tokens:
                  probe === 'language-review'
                    ? 1024
                    : probe === 'suggestion'
                      ? 4096
                      : probe === 'translation'
                        ? 8192
                        : 32768,
              }
            : probe
              ? { thinking: { type: 'disabled' }, max_tokens: 8 }
              : {
                  response_format: { type: 'json_object' },
                  max_tokens: 32_768,
                }),
        }),
      });
    } catch (e) {
      throw new ReviewFailure(
        e instanceof Error && e.name === 'TimeoutError'
          ? '连接超时'
          : '无法连接 DeepSeek',
      );
    }
    if (!response.ok) {
      const messages: Record<number, string> = {
        400: '模型或请求参数不可用',
        401: 'API Key 无效',
        402: '账户余额不足',
        403: '无权使用该模型',
        404: '模型不可用',
        429: '服务限流',
      };
      throw new ReviewFailure(
        messages[response.status] ?? 'DeepSeek 服务暂不可用',
        response.status,
      );
    }
    const data = (await response.json()) as ProviderResponse;
    return {
      usage: reviewUsage(model, data.usage, at),
      content: data.choices?.[0]?.message?.content,
      finishReason: data.choices?.[0]?.finish_reason,
    };
  }
}
export const formatInstruction =
  '用 JSON 返回 {"summary":"客户最新要求","coverage":"材料覆盖与缺口","warningNotes":[],"severe":[],"medium":[],"minor":[]}。每条建议为 {"title":"具体问题","evidence":"原句和位置","impact":"影响","action":"修改建议","sources":["用户材料中提供的来源标识"]}，无问题用空数组。warningNotes 按 plan.warnings 的顺序逐条给出一句对本客户的影响或提醒，无警告则为空数组。';
export function parseReport(content: string | undefined, warningCount: number) {
  let r: Record<string, unknown>;
  try {
    r = JSON.parse(content ?? '') as Record<string, unknown>;
  } catch {
    throw new ReviewFailure('模型未返回完整报告');
  }
  if (!r || typeof r.summary !== 'string' || typeof r.coverage !== 'string')
    throw new ReviewFailure('报告缺少客户摘要或材料范围');
  if (
    !Array.isArray(r.warningNotes) ||
    r.warningNotes.length !== warningCount ||
    !r.warningNotes.every((v) => typeof v === 'string' && v.trim())
  )
    throw new ReviewFailure('报告未逐项复核已确认警告');
  for (const level of ['severe', 'medium', 'minor']) {
    const items = r[level];
    if (
      !Array.isArray(items) ||
      !items.every(
        (item: Record<string, unknown>) =>
          item &&
          ['title', 'evidence', 'impact', 'action'].every(
            (k) => typeof item[k] === 'string',
          ) &&
          Array.isArray(item.sources) &&
          item.sources.every((s) => typeof s === 'string'),
      )
    )
      throw new ReviewFailure('模型建议结构不完整');
  }
  return {
    warningNotes: r.warningNotes,
    summary: r.summary,
    coverage: r.coverage,
    severe: r.severe,
    medium: r.medium,
    minor: r.minor,
  };
}
