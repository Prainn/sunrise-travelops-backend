import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { z } from 'zod';
import { reviewsSql } from '../ai-review/review-usage-summary';
import { providers } from '../ai-review/billing-key';
import { ReviewSettings } from '../ai-review/review-settings.service';
import { paging, read, uuid, type User } from './shared';

const coreFeatures = [
  'review',
  'language',
  'suggestion',
  'translation',
  'tripCard',
  'assistant',
] as const;
export const usageFeatures = [...coreFeatures, 'knowledge', 'check'] as const;
const feature = z.enum(usageFeatures);
const query = z
  .strictObject({
    ...paging,
    view: z
      .enum([
        'features',
        'people',
        'sessions',
        'turns',
        'calls',
        'day',
        'month',
        'models',
        'quality',
      ])
      .default('features'),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    userId: uuid.optional(),
    feature: feature.optional(),
    features: z
      .string()
      .transform((v) => v.split(','))
      .pipe(z.array(feature))
      .optional(),
    sessionId: uuid.optional(),
    turnId: uuid.optional(),
    provider: z.enum(providers).optional(),
    keyId: z
      .union([
        z.enum(['current', 'history', 'unassigned']),
        uuid.transform((id) => id.toLowerCase()),
      ])
      .optional(),
    model: z.string().max(80).optional(),
    outcome: z.string().max(30).optional(),
    sort: z
      .enum(['cost', 'turnCost', 'input', 'retryCost', 'time'])
      .default('cost'),
  })
  .refine((q) => q.view === 'features' || (!q.provider && !q.keyId), {
    message: '仅费用总览可按服务商或密钥筛选',
  })
  .refine((q) => !q.feature || !q.features, {
    path: ['features'],
    message: 'feature 和 features 只能传一个',
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to);
// On the confirmed DeepSeek switch date production had no earlier daily-only
// usage. Use that day's per-call data instead of charging a whole day to one key.
const base =
  reviewsSql +
  `,
 cfg AS (SELECT installed_at,cutover,
    least(cutover,(SELECT date_trunc('day',inferred_from,'Asia/Shanghai') FROM website_ai_keys WHERE inferred_from IS NOT NULL)) AS detail_since
    FROM website_assistant_settings WHERE id=1),
 raw AS NOT MATERIALIZED (
 SELECT id,started_at,user_id,session_id,turn_id,feature,step,model,outcome,retry,elapsed_ms,context_tokens,
 (usage->>'input')::numeric input,(usage->>'output')::numeric output,(usage->>'total')::numeric tokens,(usage->>'cacheHit')::numeric hits,(usage->>'estimatedCost')::numeric cost,
 (usage->'unitRatesPerMillion'->>2)::numeric output_rate,key_id
 FROM website_ai_calls,cfg WHERE CASE
   WHEN feature IN ('tripCard','suggestion','translation') THEN started_at>=detail_since
   WHEN feature IN ('review','language') THEN started_at>=installed_at
   ELSE true END
 UNION ALL SELECT id,created_at,actor_id,NULL,NULL,'review','legacy',model,status,0,NULL,NULL,input_tokens,output_tokens,tokens,hits,cost,output_rate,NULL FROM valued,cfg WHERE created_at<installed_at
 UNION ALL SELECT id,created_at,actor_id,NULL,NULL,'language','legacy',model,status,0,NULL,NULL,(usage->>'input')::numeric,(usage->>'output')::numeric,(usage->>'total')::numeric,
 (usage->>'cacheHit')::numeric,(usage->>'estimatedCost')::numeric,(usage->'unitRatesPerMillion'->>2)::numeric,NULL FROM website_language_tasks,cfg WHERE created_at<installed_at
 UNION ALL SELECT NULL,day::timestamp AT TIME ZONE 'Asia/Shanghai',NULL,NULL,NULL,feature,'daily','unknown','unknown',0,NULL,NULL,input_tokens,output_tokens,total_tokens,NULL,cost,NULL,NULL FROM whatsapp_ai_usage_daily,cfg WHERE day::timestamp AT TIME ZONE 'Asia/Shanghai'<detail_since
 UNION ALL SELECT NULL,day::timestamp AT TIME ZONE 'Asia/Shanghai',NULL,NULL,NULL,'tripCard','daily','unknown','unknown',0,NULL,NULL,input_tokens,output_tokens,total_tokens,NULL,cost,NULL,NULL FROM trip_card_ai_usage_daily,cfg WHERE day::timestamp AT TIME ZONE 'Asia/Shanghai'<detail_since
 ), attributed AS NOT MATERIALIZED (
 SELECT raw.*,coalesce(raw.key_id,
   CASE WHEN model LIKE 'deepseek%' THEN (SELECT id FROM website_ai_keys k
     WHERE raw.started_at>=k.inferred_from AND raw.started_at<k.registered_at) END) AS billed_key
 FROM raw
 ), priced AS NOT MATERIALIZED (
 SELECT attributed.*,
   CASE WHEN hits BETWEEN 0 AND input THEN input-hits END AS misses,
   CASE WHEN output=0 AND cost IS NOT NULL THEN 0
        WHEN output*output_rate/1000000 BETWEEN 0 AND cost THEN output*output_rate/1000000
   END AS output_cost
 FROM attributed
 ), filtered AS (SELECT *, cost-output_cost AS input_cost, (started_at AT TIME ZONE 'Asia/Shanghai')::date AS day FROM priced
 WHERE ($9::text IS NULL OR $9=coalesce((SELECT provider FROM website_ai_keys WHERE id=billed_key),
   CASE WHEN model IN ('qwen3.7-text-embedding','text-embedding-v4') THEN 'bailian' ELSE 'deepseek' END))
 AND ($10::text IS NULL OR CASE $10
   WHEN 'current' THEN billed_key IN (SELECT id FROM website_ai_keys WHERE active)
   WHEN 'history' THEN billed_key IS NULL OR billed_key IN (SELECT id FROM website_ai_keys WHERE NOT active)
   WHEN 'unassigned' THEN billed_key IS NULL
   ELSE billed_key::text=$10 END)
 AND ($1::date IS NULL OR started_at>=$1::date::timestamp AT TIME ZONE 'Asia/Shanghai') AND ($2::date IS NULL OR started_at<($2::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')
 AND ($3::uuid IS NULL OR user_id=$3) AND ($4::text[] IS NULL OR feature=ANY($4)) AND ($5::uuid IS NULL OR session_id=$5)
 AND ($6::text IS NULL OR model=$6) AND ($7::text IS NULL OR outcome=$7) AND ($8::uuid IS NULL OR turn_id=$8))`;
const sums = `count(*)::int records,count(id)::int calls,count(DISTINCT day)::int "activeDays",count(DISTINCT session_id)::int "activeSessions",count(DISTINCT turn_id)::int rounds,
 (CASE WHEN count(*)=0 THEN 0 ELSE sum(input) END)::float8 input,
 (CASE WHEN count(*)=0 THEN 0 ELSE sum(output) END)::float8 output,
 (CASE WHEN count(*)=0 THEN 0 ELSE sum(tokens) END)::float8 tokens,sum(hits) FILTER(WHERE misses IS NOT NULL)::float8 "cacheHit",
 sum(misses)::float8 "cacheMiss",
 (sum(hits) FILTER(WHERE misses IS NOT NULL)/nullif(sum(input) FILTER(WHERE misses IS NOT NULL),0))::float8 "cacheHitRate",
 trim_scale(sum(input_cost))::text "inputCost",trim_scale(sum(output_cost))::text "outputCost",
 trim_scale(sum(cost) FILTER(WHERE output_cost IS NULL))::text "unallocatedCost",
 (CASE WHEN count(*)=0 THEN 0 ELSE sum(cost) END)::text cost,
 count(*) FILTER(WHERE cost IS NULL)::int "missingCost",count(*) FILTER(WHERE input IS NULL OR output IS NULL OR tokens IS NULL)::int "missingUsage",
 CASE WHEN count(*) FILTER(WHERE session_id IS NOT NULL AND cost IS NULL)=0 THEN (sum(cost) FILTER(WHERE session_id IS NOT NULL)/nullif(count(DISTINCT session_id),0))::text END "sessionCost",
 CASE WHEN count(*) FILTER(WHERE turn_id IS NOT NULL AND cost IS NULL)=0 THEN (sum(cost) FILTER(WHERE turn_id IS NOT NULL)/nullif(count(DISTINCT turn_id),0))::text END "turnCost",
 count(*) FILTER(WHERE retry>0)::int retries,sum(cost) FILTER(WHERE retry>0)::text "retryCost",
 count(*) FILTER(WHERE outcome IN ('failed','failure','timeout'))::int failures,count(*) FILTER(WHERE outcome='timeout')::int timeouts,
 count(*) FILTER(WHERE outcome IN ('success','completed'))::float8/nullif(count(*) FILTER(WHERE outcome NOT IN ('running','unknown')),0) "successRate",
 avg(elapsed_ms)::float8 "meanMs",percentile_cont(0.95) WITHIN GROUP(ORDER BY elapsed_ms) "p95Ms",max(started_at) "lastAt"`;

// Use the full billing history for the page's sessions, independently of the
// report filters. Group references separately so they never multiply call costs.
const sessionPage = `
 , lifetime AS (
   SELECT r.session_id, sum(r.cost)::text cost, sum(r.tokens) tokens
   FROM raw r JOIN page p ON p.k::uuid=r.session_id
   WHERE r.session_id IS NOT NULL GROUP BY r.session_id
 ), session_refs AS (
   SELECT t.session_id,array_agg(DISTINCT ref) refs
   FROM page p JOIN website_ai_turns t ON t.session_id=p.k::uuid
   CROSS JOIN LATERAL unnest(t.refs) ref GROUP BY t.session_id
 ), details AS (
   SELECT p.k, p.stats || jsonb_build_object(
     'userId',s.owner_id,'ownerName',coalesce(nullif(trim(u.nickname),''),nullif(u.username,'')),
     'createdAt',s.created_at,'updatedAt',s.updated_at,
     'deleted',s.deleted,'archived',s.archived,'continued',s.continued,
     'readOnly',s.rounds>=100 OR s.tokens>=100000,'originalTokens',s.tokens,
     'lifetimeRounds',s.rounds,'lifetimeCost',l.cost,'lifetimeTokens',l.tokens,'refs',r.refs
   ) stats
   FROM page p JOIN website_ai_sessions s ON s.id=p.k::uuid
   LEFT JOIN users u ON u.id=s.owner_id
   LEFT JOIN lifetime l ON l.session_id=s.id
   LEFT JOIN session_refs r ON r.session_id=s.id
 )`;
@Injectable()
export class Usage {
  constructor(
    private db: DataSource,
    private settings: ReviewSettings,
  ) {}
  async list(u: User, input: unknown) {
    this.settings.assertManager(u);
    const q = read(query, input),
      params = [
        q.from,
        q.to,
        q.userId,
        q.feature ? [q.feature] : q.features,
        q.sessionId,
        q.model,
        q.outcome,
        q.turnId,
        q.provider,
        q.keyId,
      ];
    const dimension = {
      features: 'feature',
      models: 'model',
      people:
        "coalesce(user_id::text,case when step='daily' then 'unknown' else 'system' end)",
      sessions: 'session_id::text',
      turns: 'turn_id::text',
      calls: 'id::text',
      day: "to_char(day,'YYYY-MM-DD')",
      month: "to_char(day,'YYYY-MM')",
      quality: 'step',
    }[q.view];
    // Keep all matching records in the summary, including failures without a tariff.
    const paidOnly = q.view !== 'features' && q.view !== 'quality';
    let sql =
      base +
      `, ag AS (
      SELECT ${dimension} k,${sums} FROM filtered GROUP BY 1
      ${paidOnly ? 'HAVING count(id)>0 AND sum(cost)>0' : ''}
    ), a AS (SELECT k,to_jsonb(ag)-'k' stats FROM ag WHERE k IS NOT NULL)`;
    let rows = 'SELECT k,stats FROM a';
    const pageParams: unknown[] = [q.pageSize, (q.page - 1) * q.pageSize];
    if (q.view === 'features') {
      pageParams.push(usageFeatures, coreFeatures);
      rows = `SELECT f.feature k, coalesce(a.stats,to_jsonb(empty_stats)) stats, f.ord
        FROM unnest($13::text[]) WITH ORDINALITY f(feature,ord)
        LEFT JOIN a ON a.k=f.feature
        CROSS JOIN (SELECT ${sums} FROM filtered WHERE false) empty_stats
        WHERE a.k IS NOT NULL OR ($4::text[] IS NULL AND f.feature=ANY($14::text[]))`;
    }
    if (q.view === 'calls')
      rows = `SELECT f.id::text k, jsonb_build_object(
          'id',f.id,'started_at',f.started_at,'user_id',f.user_id,'actorName',u.nickname,
          'session_id',f.session_id,'turn_id',f.turn_id,'feature',f.feature,'step',f.step,
          'model',f.model,'outcome',f.outcome,'retry',f.retry,'elapsed_ms',f.elapsed_ms,
          'context_tokens',f.context_tokens,'input',f.input,'output',f.output,'tokens',f.tokens,
          'hits',f.hits,'cacheMiss',f.misses,'cacheHitRate',CASE WHEN f.misses IS NOT NULL THEN f.hits/nullif(f.input,0) END,
          'inputCost',trim_scale(f.input_cost)::text,'outputCost',trim_scale(f.output_cost)::text,
          'unallocatedCost',CASE WHEN f.output_cost IS NULL THEN f.cost::text END,'cost',f.cost::text) stats
        FROM filtered f LEFT JOIN users u ON u.id=f.user_id
        WHERE f.id IS NOT NULL AND f.cost>0`;
    if (q.view === 'people')
      rows = `SELECT a.k, a.stats || jsonb_build_object('name',coalesce(u.nickname,a.k)) stats
        FROM a LEFT JOIN users u ON u.id::text=a.k`;
    if (q.view === 'sessions')
      rows = `SELECT a.k,a.stats FROM a JOIN website_ai_sessions s ON s.id=a.k::uuid
        WHERE ($3::uuid IS NULL OR s.owner_id=$3)`;
    if (q.view === 'turns')
      rows = `SELECT a.k,a.stats||jsonb_build_object('sessionId',t.session_id,'seq',t.seq,'refs',t.refs,'startedAt',t.started_at,'finishedAt',t.finished_at) stats FROM a LEFT JOIN website_ai_turns t ON t.id=a.k::uuid`;
    const metric =
      q.sort === 'time'
        ? "coalesce(stats->>'started_at',stats->>'lastAt')"
        : `(stats->>'${q.sort}')::numeric`;
    const order = q.view === 'features' ? 'ord' : `${metric} DESC NULLS LAST,k`;
    sql += `, rows AS (${rows}),
      summary AS (SELECT ${sums} FROM filtered),
      page AS (SELECT * FROM rows ORDER BY ${order} LIMIT $11 OFFSET $12)
      ${q.view === 'sessions' ? sessionPage : ''}
      SELECT (SELECT count(*)::int FROM rows) total,
        (SELECT to_jsonb(summary) FROM summary) summary,
        (SELECT cutover FROM cfg) cutover,
        ${
          q.view === 'features'
            ? `coalesce((SELECT jsonb_agg(jsonb_build_object('id',id,'provider',provider,'suffix',suffix,
          'current',active,'activatedAt',activated_at,'registeredAt',registered_at,'inferredFrom',inferred_from)
          ORDER BY active DESC,activated_at DESC NULLS LAST,registered_at DESC,id) FROM website_ai_keys),'[]') AS "billingKeys",`
            : ''
        }
        coalesce((SELECT jsonb_agg(jsonb_build_object('key',k)||stats ORDER BY ${order}) FROM ${q.view === 'sessions' ? 'details' : 'page'}),'[]') list`;
    const [response] = await this.db.query<Record<string, unknown>[]>(sql, [
      ...params,
      ...pageParams,
    ]);
    if (q.view === 'quality') {
      const [effects] = await this.db.query<Record<string, unknown>[]>(
        base +
          `, turns AS (SELECT t.started_at,t.finished_at,t.metrics,t.feedback FROM website_ai_turns t JOIN website_ai_sessions s ON s.id=t.session_id WHERE ($3::uuid IS NULL OR s.owner_id=$3) AND ($5::uuid IS NULL OR s.id=$5) AND ($8::uuid IS NULL OR t.id=$8) AND ($1::date IS NULL OR (t.started_at AT TIME ZONE 'Asia/Shanghai')::date>=$1) AND ($2::date IS NULL OR (t.started_at AT TIME ZONE 'Asia/Shanghai')::date<=$2) AND (($4::text[] IS NULL AND $6::text IS NULL AND $7::text IS NULL) OR t.id IN(SELECT turn_id FROM filtered))),
 forms AS(SELECT questioned,state FROM website_ai_forms WHERE ($4::text[] IS NULL OR 'assistant'=ANY($4)) AND ($3::uuid IS NULL OR owner_id=$3) AND ($5::uuid IS NULL OR session_id=$5) AND ($1::date IS NULL OR (created_at AT TIME ZONE 'Asia/Shanghai')::date>=$1) AND ($2::date IS NULL OR (created_at AT TIME ZONE 'Asia/Shanghai')::date<=$2))
 SELECT avg(extract(epoch from finished_at-started_at)*1000)::float8 "meanTurnMs",percentile_cont(.95) WITHIN GROUP(ORDER BY extract(epoch from finished_at-started_at)*1000) "p95TurnMs",sum((metrics->>'citations')::int)::int citations,
 (SELECT jsonb_object_agg(key,n) FROM (SELECT key,count(*) n FROM (SELECT 'feedback.'||feedback key FROM turns UNION ALL SELECT 'knowledge.'||(metrics->>'knowledge') FROM turns UNION ALL SELECT 'resources.'||(metrics->>'resources') FROM turns) z WHERE key IS NOT NULL GROUP BY key) y) retrieval,
 (SELECT jsonb_build_object('started',count(*),'questioned',count(*) FILTER(WHERE questioned),'created',count(*) FILTER(WHERE state='created'),'cancelled',count(*) FILTER(WHERE state='cancelled')) FROM forms) forms FROM turns`,
        params,
      );
      response.effects = effects;
    }
    return { ...response, page: q.page, pageSize: q.pageSize, currency: 'CNY' };
  }
}
