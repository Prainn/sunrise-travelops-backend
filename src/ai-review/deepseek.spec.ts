import { reviewUsage } from './deepseek';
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
