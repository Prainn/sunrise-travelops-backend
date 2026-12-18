import { DeepSeek, languageUsage, reviewUsage } from './deepseek';
import type { Model } from './review.dto';

const offPeak = new Date('2026-12-01T12:00:00+08:00');
const peak = new Date('2026-12-01T14:00:00+08:00');
const usage = {
  prompt_tokens: 1200,
  prompt_cache_hit_tokens: 800,
  prompt_cache_miss_tokens: 400,
  completion_tokens: 400,
  total_tokens: 1600,
};

it.each<[Model, Date, number[], number]>([
  ['deepseek-flash', offPeak, [0.02, 1, 4], 0.002016],
  ['deepseek-flash', peak, [0.04, 2, 8], 0.004032],
  ['deepseek-v4-pro', offPeak, [0.15, 4.5, 13.5], 0.00732],
  ['deepseek-v4-pro', peak, [0.3, 9, 27], 0.01464],
])('prices %s usage in CNY at %s', (model, time, rates, cost) => {
  expect(reviewUsage(model, usage, time)).toMatchObject({
    currency: 'CNY',
    estimatedCost: cost,
    unitRatesPerMillion: rates,
  });
});

it('preserves missing provider usage and an unknown cache split', () => {
  expect(reviewUsage('deepseek-flash', undefined, peak)).toBeNull();
  expect(
    reviewUsage(
      'deepseek-flash',
      {
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 2,
      },
      peak,
    ),
  ).toMatchObject({ currency: 'CNY', total: 2, estimatedCost: null });
});

it.each([
  { probe: false, timeout: 480_000 },
  { probe: true, timeout: 30_000 },
  { probe: 'language' as const, timeout: 120_000 },
  { probe: 'language-review' as const, timeout: 45_000 },
])(
  'uses the configured request deadline for probe=$probe',
  async ({ probe, timeout }) => {
    const deadline = jest.spyOn(AbortSignal, 'timeout');
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
      }),
    );
    try {
      await new DeepSeek().complete(
        'fixture',
        'deepseek-flash',
        'system',
        'input',
        probe,
      );
      expect(deadline).toHaveBeenCalledWith(timeout);
      const init = fetch.mock.calls[0]?.[1];
      expect(init?.signal).toBe(deadline.mock.results[0].value);
      if (probe === 'language' || probe === 'language-review') {
        if (typeof init?.body !== 'string') throw Error('missing JSON body');
        expect(JSON.parse(init.body)).toMatchObject({
          max_tokens: probe === 'language-review' ? 1024 : 32768,
          thinking: { type: 'disabled' },
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'system' },
            { role: 'user', content: 'input' },
          ],
        });
      }
    } finally {
      fetch.mockRestore();
      deadline.mockRestore();
    }
  },
);

it('合并生成与复核各自时段的用量，不补造缺失的费用', () => {
  const first = reviewUsage('deepseek-flash', usage, offPeak);
  const second = reviewUsage('deepseek-flash', usage, peak);
  expect(languageUsage(first, second)).toMatchObject({
    input: 2400,
    output: 800,
    total: 3200,
    cacheHit: 1600,
    cacheMiss: 800,
    estimatedCost: 0.006048,
    unitRatesPerMillion: [],
  });
  const unknown = reviewUsage(
    'deepseek-flash',
    {
      prompt_tokens: 1,
      completion_tokens: 2,
      total_tokens: 3,
    },
    offPeak,
  );
  expect(languageUsage(first, unknown)).toMatchObject({
    total: 1603,
    estimatedCost: null,
    cacheHit: null,
    cacheMiss: null,
  });
  expect(languageUsage(first, null)).toEqual(first);
  expect(languageUsage(null, second)).toEqual(second);
  expect(languageUsage(null, null)).toBeNull();
});
