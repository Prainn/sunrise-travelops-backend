import type { DataSource } from 'typeorm';
import type { reviewUsage } from './deepseek';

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
export const reviewsSql = `    WITH tariffs(model, usd_hit, usd_miss, usd_output, cny_hit, cny_miss, cny_output) AS (
      VALUES ('deepseek-flash', 0.003, 0.15, 0.60, 0.02, 1, 4),
             ('deepseek-v4-pro', 0.022, 0.66, 1.98, 0.15, 4.5, 13.5)
    ), legacy AS (
      SELECT model, jsonb_build_array(usd_hit*m, usd_miss*m, usd_output*m) AS rates,
             cny_hit*m AS hit, cny_miss*m AS miss, cny_output*m AS output
      FROM tariffs CROSS JOIN (VALUES (1), (2)) AS tier(m)
    ), valued AS (
      SELECT r.id,r.actor_id,r.model,r.status,r.created_at,(r.usage->>'input')::numeric AS input_tokens,(r.usage->>'output')::numeric AS output_tokens,(r.usage->>'total')::numeric AS tokens, r.usage->>'currency' AS currency,
        (r.usage->>'cacheHit')::numeric AS hits,
        CASE r.usage->>'currency'
          WHEN 'CNY' THEN (r.usage->'unitRatesPerMillion'->>2)::numeric
          WHEN 'USD' THEN l.output
        END AS output_rate,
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
`;
export async function readUsageSummary(db: DataSource) {
  const [summary] = await db.query<UsageSummary[]>(`
    ${reviewsSql}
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

export async function recordTripCardUsage(
  db: DataSource,
  startedAt: Date,
  usage: ReturnType<typeof reviewUsage>,
) {
  await db.query(
    `INSERT INTO trip_card_ai_usage_daily AS a(day,input_tokens,output_tokens,total_tokens,cost)
     VALUES (($1::timestamptz AT TIME ZONE 'Asia/Shanghai')::date,$2,$3,$4,$5)
     ON CONFLICT (day) DO UPDATE SET
       input_tokens=coalesce(a.input_tokens+excluded.input_tokens,a.input_tokens,excluded.input_tokens),
       output_tokens=coalesce(a.output_tokens+excluded.output_tokens,a.output_tokens,excluded.output_tokens),
       total_tokens=coalesce(a.total_tokens+excluded.total_tokens,a.total_tokens,excluded.total_tokens),
       cost=coalesce(a.cost+excluded.cost,a.cost,excluded.cost)`,
    [
      startedAt,
      usage?.input ?? null,
      usage?.output ?? null,
      usage?.total ?? null,
      usage?.estimatedCost ?? null,
    ],
  );
}

type CostRow = {
  feature:
    'review' | 'language' | 'suggestion' | 'translation' | 'tripCard' | 'total';
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  estimatedCost: string | null;
};
export async function readCostOverview(
  db: DataSource,
  q: { from?: string; to?: string },
) {
  const rows = await db.query<CostRow[]>(
    `
 ${reviewsSql}, usage_rows AS (
   SELECT 'review' AS feature,created_at,input_tokens,output_tokens,tokens,cost FROM valued
   UNION ALL SELECT 'language',created_at,(usage->>'input')::numeric,(usage->>'output')::numeric,
     (usage->>'total')::numeric,(usage->>'estimatedCost')::numeric FROM website_language_tasks
   UNION ALL SELECT feature,day::timestamp AT TIME ZONE 'Asia/Shanghai',input_tokens,output_tokens,total_tokens,cost FROM whatsapp_ai_usage_daily
   UNION ALL SELECT 'tripCard',day::timestamp AT TIME ZONE 'Asia/Shanghai',input_tokens,output_tokens,total_tokens,cost FROM trip_card_ai_usage_daily
 ), filtered AS (
   SELECT * FROM usage_rows WHERE ($1::date IS NULL OR created_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Shanghai'))
     AND ($2::date IS NULL OR created_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai'))
 )
 SELECT coalesce(f.feature,'total') AS feature,
    (CASE WHEN count(u.feature)=0 THEN 0 ELSE sum(input_tokens) END)::float8 AS "inputTokens",
    (CASE WHEN count(u.feature)=0 THEN 0 ELSE sum(output_tokens) END)::float8 AS "outputTokens",
    (CASE WHEN count(u.feature)=0 THEN 0 ELSE sum(tokens) END)::float8 AS "totalTokens",
    round(CASE WHEN count(u.feature)=0 THEN 0 ELSE sum(cost) END,2)::text AS "estimatedCost"
 FROM (VALUES ('review',1),('language',2),('suggestion',3),('translation',4),('tripCard',5)) f(feature,ord)
 LEFT JOIN filtered u ON u.feature=f.feature
 GROUP BY GROUPING SETS ((f.feature,f.ord),()) ORDER BY f.ord NULLS LAST
 `,
    [q.from ?? null, q.to ?? null],
  );
  return {
    currency: 'CNY',
    list: rows.slice(0, -1),
    total: rows[rows.length - 1],
  };
}
