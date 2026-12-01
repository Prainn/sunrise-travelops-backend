import type { DataSource } from 'typeorm';

export interface UsageSummary {
  recordCount: number;
  totalTokens: number | null;
  estimatedCost: number | null;
  currency: 'CNY';
  unknownTokenRecords: number;
  unknownCostRecords: number;
  repricedUsdRecords: number;
}

// Frozen USD and CNY tariffs from the currency transition. Match the original
// tariff snapshot, so changes to today's prices cannot revalue older reviews.
export async function readUsageSummary(db: DataSource) {
  const [summary] = await db.query<UsageSummary[]>(`
    WITH tariffs(model, usd_hit, usd_miss, usd_output, cny_hit, cny_miss, cny_output) AS (
      VALUES ('deepseek-flash', 0.003, 0.15, 0.60, 0.02, 1, 4),
             ('deepseek-v4-pro', 0.022, 0.66, 1.98, 0.15, 4.5, 13.5)
    ), legacy AS (
      SELECT model, jsonb_build_array(usd_hit*m, usd_miss*m, usd_output*m) AS rates,
             cny_hit*m AS hit, cny_miss*m AS miss, cny_output*m AS output
      FROM tariffs CROSS JOIN (VALUES (1), (2)) AS tier(m)
    ), valued AS (
      SELECT (r.usage->>'total')::numeric AS tokens, r.usage->>'currency' AS currency,
        CASE r.usage->>'currency'
          WHEN 'CNY' THEN (r.usage->>'estimatedCost')::numeric
          WHEN 'USD' THEN ((r.usage->>'cacheHit')::numeric * l.hit
                         + (r.usage->>'cacheMiss')::numeric * l.miss
                         + (r.usage->>'output')::numeric * l.output) / 1000000
        END AS cost
      FROM website_ai_reviews r LEFT JOIN legacy l
        ON r.usage->>'currency' = 'USD' AND r.model = l.model
        AND r.usage->'unitRatesPerMillion' = l.rates
    )
    SELECT count(*)::int AS "recordCount",
      (CASE WHEN count(*) = 0 THEN 0 ELSE sum(tokens) END)::float8 AS "totalTokens",
      (CASE WHEN count(*) = 0 THEN 0 ELSE sum(cost) END)::float8 AS "estimatedCost",
      'CNY' AS currency,
      (count(*) - count(tokens))::int AS "unknownTokenRecords",
      (count(*) - count(cost))::int AS "unknownCostRecords",
      count(cost) FILTER (WHERE currency = 'USD')::int AS "repricedUsdRecords"
    FROM valued
  `);
  return summary;
}
