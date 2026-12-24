import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { z } from 'zod';
import { reviewsSql } from '../ai-review/review-usage-summary';
import { ReviewSettings } from '../ai-review/review-settings.service';
import { paging, read, uuid, type User } from './shared';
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
    feature: z.string().max(50).optional(),
    sessionId: uuid.optional(),
    turnId: uuid.optional(),
    model: z.string().max(80).optional(),
    outcome: z.string().max(30).optional(),
    sort: z
      .enum(['cost', 'turnCost', 'input', 'retryCost', 'time'])
      .default('cost'),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to);
const base =
  reviewsSql +
  `,
 cfg AS (SELECT installed_at,cutover FROM website_assistant_settings WHERE id=1),
 raw AS NOT MATERIALIZED (
 SELECT id,started_at,user_id,session_id,turn_id,feature,step,model,outcome,retry,elapsed_ms,context_tokens,
 (usage->>'input')::numeric input,(usage->>'output')::numeric output,(usage->>'total')::numeric tokens,(usage->>'cacheHit')::numeric hits,(usage->>'estimatedCost')::numeric cost
 FROM website_ai_calls,cfg WHERE feature NOT IN ('tripCard','suggestion','translation') OR started_at>=cutover
 UNION ALL SELECT id,created_at,actor_id,NULL,NULL,'review','legacy',model,status,0,NULL,NULL,input_tokens,output_tokens,tokens,NULL,cost FROM valued,cfg WHERE created_at<installed_at
 UNION ALL SELECT id,created_at,actor_id,NULL,NULL,'language','legacy',model,status,0,NULL,NULL,(usage->>'input')::numeric,(usage->>'output')::numeric,(usage->>'total')::numeric,NULL,(usage->>'estimatedCost')::numeric FROM website_language_tasks,cfg WHERE created_at<installed_at
 UNION ALL SELECT NULL,day::timestamp AT TIME ZONE 'Asia/Shanghai',NULL,NULL,NULL,feature,'daily','unknown','unknown',0,NULL,NULL,input_tokens,output_tokens,total_tokens,NULL,cost FROM whatsapp_ai_usage_daily,cfg WHERE day::timestamp AT TIME ZONE 'Asia/Shanghai'<cutover
 UNION ALL SELECT NULL,day::timestamp AT TIME ZONE 'Asia/Shanghai',NULL,NULL,NULL,'tripCard','daily','unknown','unknown',0,NULL,NULL,input_tokens,output_tokens,total_tokens,NULL,cost FROM trip_card_ai_usage_daily,cfg WHERE day::timestamp AT TIME ZONE 'Asia/Shanghai'<cutover
 ), filtered AS (SELECT *, (started_at AT TIME ZONE 'Asia/Shanghai')::date AS day FROM raw
 WHERE ($1::date IS NULL OR started_at>=$1::date::timestamp AT TIME ZONE 'Asia/Shanghai') AND ($2::date IS NULL OR started_at<($2::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')
 AND ($3::uuid IS NULL OR user_id=$3) AND ($4::text IS NULL OR feature=$4) AND ($5::uuid IS NULL OR session_id=$5)
 AND ($6::text IS NULL OR model=$6) AND ($7::text IS NULL OR outcome=$7) AND ($8::uuid IS NULL OR turn_id=$8))`;
const sums = `count(*)::int records,count(id)::int calls,count(DISTINCT day)::int "activeDays",count(DISTINCT session_id)::int "activeSessions",count(DISTINCT turn_id)::int rounds,
 sum(input)::float8 input,sum(output)::float8 output,sum(tokens)::float8 tokens,sum(hits)::float8 "cacheHit",sum(cost)::text cost,
 count(*) FILTER(WHERE cost IS NULL)::int "missingCost",count(*) FILTER(WHERE tokens IS NULL)::int "missingUsage",
 CASE WHEN count(*) FILTER(WHERE session_id IS NOT NULL AND cost IS NULL)=0 THEN (sum(cost) FILTER(WHERE session_id IS NOT NULL)/nullif(count(DISTINCT session_id),0))::text END "sessionCost",
 CASE WHEN count(*) FILTER(WHERE turn_id IS NOT NULL AND cost IS NULL)=0 THEN (sum(cost) FILTER(WHERE turn_id IS NOT NULL)/nullif(count(DISTINCT turn_id),0))::text END "turnCost",
 count(*) FILTER(WHERE retry>0)::int retries,sum(cost) FILTER(WHERE retry>0)::text "retryCost",
 count(*) FILTER(WHERE outcome IN ('failed','failure','timeout'))::int failures,count(*) FILTER(WHERE outcome='timeout')::int timeouts,
 count(*) FILTER(WHERE outcome IN ('success','completed'))::float8/nullif(count(*) FILTER(WHERE outcome NOT IN ('running','unknown')),0) "successRate",
 avg(elapsed_ms)::float8 "meanMs",percentile_cont(0.95) WITHIN GROUP(ORDER BY elapsed_ms) "p95Ms",max(started_at) "lastAt"`;
const zero = `coalesce(a.stats,jsonb_build_object('calls',0,'activeDays',0,'activeSessions',0,'rounds',0,'input',0,'output',0,'tokens',0,'cost','0','missingCost',0,'missingUsage',0))`;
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
     'userId',s.owner_id,'createdAt',s.created_at,'updatedAt',s.updated_at,
     'deleted',s.deleted,'archived',s.archived,'continued',s.continued,
     'readOnly',s.rounds>=100 OR s.tokens>=100000,'originalTokens',s.tokens,
     'lifetimeRounds',s.rounds,'lifetimeCost',l.cost,'lifetimeTokens',l.tokens,'refs',r.refs
   ) stats
   FROM page p JOIN website_ai_sessions s ON s.id=p.k::uuid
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
        q.feature,
        q.sessionId,
        q.model,
        q.outcome,
        q.turnId,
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
    let sql =
      base +
      `, ag AS(SELECT ${dimension} k,${sums} FROM filtered GROUP BY 1), a AS(SELECT k,to_jsonb(ag)-'k' stats FROM ag WHERE k IS NOT NULL)`;
    let rows = 'SELECT k,stats FROM a';
    if (q.view === 'calls')
      rows =
        "SELECT id::text k,to_jsonb(f)-'day' stats FROM filtered f WHERE step<>'daily'";
    if (q.view === 'people')
      rows = `SELECT coalesce(p.id::text,a.k) k,${zero}||jsonb_build_object('name',coalesce(p.name,u.nickname,a.k)) stats FROM a FULL JOIN
 (SELECT DISTINCT u.id,u.nickname name FROM users u JOIN user_identities i ON i.user_id=u.id JOIN identity_roles ir ON ir.identity_id=i.id JOIN roles r ON r.id=ir.role_id WHERE i.scope='website' AND r.code='COORDINATOR' AND r.is_enabled AND u.status='enabled' AND u.deleted_at IS NULL AND ($3::uuid IS NULL OR u.id=$3)) p ON p.id::text=a.k LEFT JOIN users u ON u.id::text=a.k`;
    if (q.view === 'sessions')
      rows = `SELECT s.id::text k,${zero} stats
        FROM website_ai_sessions s LEFT JOIN a ON s.id=a.k::uuid WHERE ($3::uuid IS NULL OR s.owner_id=$3) AND ($5::uuid IS NULL OR s.id=$5) AND (a.k IS NOT NULL OR ($4::text IS NULL AND $6::text IS NULL AND $7::text IS NULL AND $8::uuid IS NULL AND ($1::date IS NULL OR (s.updated_at AT TIME ZONE 'Asia/Shanghai')::date>=$1) AND ($2::date IS NULL OR (s.created_at AT TIME ZONE 'Asia/Shanghai')::date<=$2)))`;
    if (q.view === 'turns')
      rows = `SELECT a.k,a.stats||jsonb_build_object('sessionId',t.session_id,'seq',t.seq,'refs',t.refs,'startedAt',t.started_at,'finishedAt',t.finished_at) stats FROM a LEFT JOIN website_ai_turns t ON t.id=a.k::uuid`;
    const order =
      q.sort === 'time'
        ? "coalesce(stats->>'started_at',stats->>'lastAt')"
        : `(stats->>'${q.sort}')::numeric`;
    const sort = `${order} DESC NULLS LAST,k`;
    sql += `, rows AS (${rows}), summary AS (SELECT ${sums} FROM filtered),
      page AS (SELECT k,stats FROM rows ORDER BY ${sort} LIMIT $9 OFFSET $10)
      ${q.view === 'sessions' ? sessionPage : ''}
      SELECT (SELECT count(*)::int FROM rows) total,
        (SELECT to_jsonb(summary) FROM summary) summary,
        (SELECT cutover FROM cfg) cutover,
        coalesce((SELECT jsonb_agg(jsonb_build_object('key',k)||stats ORDER BY ${sort})
          FROM ${q.view === 'sessions' ? 'details' : 'page'}),'[]') list`;
    const [response] = await this.db.query<Record<string, unknown>[]>(sql, [
      ...params,
      q.pageSize,
      (q.page - 1) * q.pageSize,
    ]);
    if (q.view === 'quality') {
      const [effects] = await this.db.query<Record<string, unknown>[]>(
        base +
          `, turns AS (SELECT t.started_at,t.finished_at,t.metrics,t.feedback FROM website_ai_turns t JOIN website_ai_sessions s ON s.id=t.session_id WHERE ($3::uuid IS NULL OR s.owner_id=$3) AND ($5::uuid IS NULL OR s.id=$5) AND ($8::uuid IS NULL OR t.id=$8) AND ($1::date IS NULL OR (t.started_at AT TIME ZONE 'Asia/Shanghai')::date>=$1) AND ($2::date IS NULL OR (t.started_at AT TIME ZONE 'Asia/Shanghai')::date<=$2) AND (($4::text IS NULL AND $6::text IS NULL AND $7::text IS NULL) OR t.id IN(SELECT turn_id FROM filtered))),
 forms AS(SELECT questioned,state FROM website_ai_forms WHERE ($3::uuid IS NULL OR owner_id=$3) AND ($5::uuid IS NULL OR session_id=$5) AND ($1::date IS NULL OR (created_at AT TIME ZONE 'Asia/Shanghai')::date>=$1) AND ($2::date IS NULL OR (created_at AT TIME ZONE 'Asia/Shanghai')::date<=$2))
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
