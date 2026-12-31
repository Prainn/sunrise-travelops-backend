import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type Actor, IsolationHarness } from './business-isolation.harness';
import { ReviewSettings } from '../src/ai-review/review-settings.service';
import { WebsiteService } from '../src/website/website.service';
import { callContext, measured } from '../src/ai-review/call-meter';
import { Models } from '../src/assistant/models.service';
import { Chat } from '../src/assistant/chat.service';
import { Forms } from '../src/assistant/forms.service';
import type { Fields } from '../src/assistant/form-preview';
import type {
  WebsiteInquiry,
  WebsiteItinerary,
  WebsitePreview,
} from '../src/website/website.types';
import type { AuthenticatedUser } from '../src/auth/auth.types';
import { DataSource } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import {
  IntakeRecords,
  type IntakeData,
} from '../src/assistant/intake-records';

// This config controls the dev feature only. IsolationHarness connects exclusively
// to a generated, loopback-only test database.
const h = new IsolationHarness(
  { DATABASE_NAME: 'travelops_dev' },
  { aiReview: true, operationAudit: true },
);
const base = '/website/assistant';
const real = globalThis.fetch;
type Task = {
  id: string;
  version: number;
  state: string;
  payload: {
    original: string[];
    corrections: string[];
    questionsBefore?: Record<number, string[]>;
    fields: Fields;
    previousFields?: Fields;
    letterOptions?: { id: number; start: number; end: number }[];
    preview: {
      inquiry: Pick<WebsiteInquiry, 'receivedAt'>;
      questions: string[];
      issues: string[];
      changes: string[];
      coveredDays: number[];
      locations: { day?: number; field: string; index?: number }[];
      plan: Pick<
        WebsiteItinerary,
        'days' | 'duration' | 'title' | 'serviceDates' | 'startDate'
      >;
    };
  };
  result: {
    inquiryId: string;
    itineraryId: string;
    code: string;
    itineraryCode: string;
  };
};
const recordPath = (session: string, turn: string, attempt = 1) =>
  base +
  '/sessions/' +
  session +
  '/turns/' +
  turn +
  '/record?attempt=' +
  attempt;
type RecordDetail = IntakeData & {
  question: string;
  answer: string;
  original: { text: string }[];
  saved: { inquiry: WebsiteInquiry; plan: WebsiteItinerary } | null;
};
type Session = {
  intake?: boolean;
  intakeClosed?: boolean;
  intakeRecords: {
    turnId: string;
    kind: string;
    attempt: number;
    version: number;
    saved: boolean;
  }[];
  id: string;
  version: number;
  rounds: number;
  turns: {
    id: string;
    answer: string;
    state: string;
    sources: unknown[];
    metrics: Record<string, unknown>;
  }[];
};
type UsageMetrics = {
  records: number;
  calls: number;
  input: number | null;
  output: number | null;
  tokens: number | null;
  cost: string | null;
  cacheHit: number | null;
  cacheMiss: number | null;
  cacheHitRate: number | null;
  inputCost: string | null;
  outputCost: string | null;
  unallocatedCost: string | null;
  missingCost: number;
  missingUsage: number;
};
type UsageRow = UsageMetrics & {
  key: string;
  feature?: string;
  actorName?: string | null;
  ownerName?: string | null;
};
async function checkBatches(owner: Actor, manager: Actor, other: Actor) {
  const url = base + '/entries';
  const article = {
    title: '批量测试',
    category: '测试',
    body: '测试',
    source: '测试',
  };
  const create = (actor: Actor) => h.call(actor, 'POST', url, article, 201);
  const first = await create(owner),
    second = await create(owner),
    foreign = await create(other);
  const items = [first, second].map(({ id }) => ({ id, version: 1 }));
  const queue = (filter = '') =>
    h.call<{
      total: number;
      list: { id: string; state: string; content: { checkedOn?: string } }[];
    }>(
      manager,
      'GET',
      url +
        '?view=review&keyword=' +
        encodeURIComponent(article.title) +
        filter,
    );
  assert.equal((await queue()).total, 0);
  assert.equal((await queue('&state=draft')).total, 0);
  const submit = url + '/batch-submit';
  for (const bad of [
    [],
    [items[0], items[0]],
    Array.from({ length: 101 }, () => ({ id: randomUUID(), version: 1 })),
    [{ ...items[0], content: article }],
  ]) {
    await h.call(
      owner,
      'POST',
      submit,
      { items: bad },
      400,
      'VALIDATION_ERROR',
    );
  }
  type Result = {
    completed: number;
    pending: number;
    failed: { id: string; message: string }[];
  };
  const submitted = await h.call<Result>(
    owner,
    'POST',
    submit,
    { items: [...items, { id: foreign.id, version: 1 }] },
    201,
  );
  assert.equal(submitted.completed, 2);
  assert.deepEqual(
    submitted.failed.map((f) => f.id),
    [foreign.id],
  );
  const before = await queue();
  assert.equal(before.total, 2);
  assert(before.list.every((r) => r.state === 'submitted'));
  const approve = url + '/batch-approve';
  const input = { items: [items[0], { id: second.id, version: 2 }] };
  await h.call(owner, 'POST', approve, input, 403, 'AUTH_FORBIDDEN');
  const approved = await h.call<Result>(manager, 'POST', approve, input, 201);
  assert.equal(approved.completed, 1);
  assert.deepEqual(
    approved.failed.map((f) => f.id),
    [first.id],
  );
  assert.equal(
    (await h.call<Result>(manager, 'POST', approve, input, 201)).completed,
    0,
  );
  const after = await queue();
  assert.deepEqual(
    after.list.map((r) => r.id),
    before.list.map((r) => r.id),
  );
  assert.equal((await queue('&state=submitted')).total, 1);
  const checked = after.list.find((r) => r.id === second.id);
  assert.equal(checked?.state, 'approved');
  assert.match(checked?.content.checkedOn ?? '', /^\d{4}-\d{2}-\d{2}$/);
  const published = await h.call<Result>(
    manager,
    'POST',
    url + '/batch-publish',
    {
      items: [
        { id: first.id, version: 2 },
        { id: second.id, version: 3 },
      ],
    },
    201,
  );
  assert.equal(published.completed, 1);
  assert.equal(published.pending, 0);
  assert.deepEqual(
    published.failed.map((f) => f.id),
    [first.id],
  );
  assert.equal((await queue('&state=published')).total, 1);
  const byId = (id: string) =>
    h.call<typeof before>(owner, 'GET', url + '?view=live&entryId=' + id);
  assert.deepEqual(
    (await byId(second.id)).list.map((r) => r.id),
    [second.id],
  );
  assert.equal((await byId(first.id)).total, 0);
  assert.equal((await queue('&entryId=' + first.id)).total, 1);
  await h.call(
    owner,
    'GET',
    url + '?entryId=invalid',
    undefined,
    400,
    'VALIDATION_ERROR',
  );
  await h.call(
    manager,
    'POST',
    url + '/' + first.id + '/return',
    { version: 2, reason: '测试' },
    201,
  );
  assert.equal((await queue('&state=returned')).total, 1);
  const history = await h.call<{ action: string }[]>(
    manager,
    'GET',
    url + '/' + second.id + '/history',
  );
  assert.deepEqual(
    history.map((r) => r.action),
    ['publish', 'approve', 'submit', 'create'],
  );
}
async function checkHistory(a: Actor) {
  const actor = await h.call<AuthenticatedUser>(a, 'GET', '/auth/me');
  const sid = randomUUID(),
    kid = randomUUID();
  const [config] = await h.db.query<{ version: number }[]>(
    "SELECT version FROM website_config_current WHERE business_unit='website'",
  );
  await h.db.query(
    "INSERT INTO website_kb_entries(id,owner_id,state,published) VALUES($1,$2,'published',1)",
    [kid, a.id],
  );
  await h.db.query(
    "INSERT INTO website_kb_history(entry_id,version,action,actor,content) VALUES($1,1,'publish',$2,'{}')",
    [kid, a.id],
  );
  await h.db.query(
    "INSERT INTO website_ai_sessions(id,owner_id,identity_id,scope,title,rounds) VALUES($1,$2,$3,'website','synthetic',100)",
    [sid, a.id, a.identityId],
  );
  const sources = [
    { kind: 'knowledge', id: kid, version: 1 },
    { kind: 'cities', id: randomUUID(), version: config.version },
  ];
  await h.db.query(
    "INSERT INTO website_ai_turns(id,session_id,seq,kind,question,answer,state,sources) SELECT gen_random_uuid(),$1,i,'chat','fixture','example','done',$2::jsonb FROM generate_series(1,100) i",
    [sid, JSON.stringify(sources)],
  );
  const logger = h.get(DataSource).logger;
  const log = logger.logQuery.bind(logger);
  const sql: string[] = [];
  logger.logQuery = (query) => sql.push(query);
  try {
    const detail = await h.get(Chat).detail(actor, sid);
    assert.equal(detail.turns.length, 100);
    assert(detail.turns.every((t) => t.answer === 'example'));
    for (const table of ['website_kb_entries', 'website_config_current'])
      assert.equal(sql.filter((query) => query.includes(table)).length, 1);
    console.log('100 rounds, SQL statements:', sql.length);
  } finally {
    logger.logQuery = log;
  }
  const search = async (keyword: string) => {
    const { list } = await h.call<{
      list: { id: string; searchSnippet?: string | null }[];
    }>(
      a,
      'GET',
      base + '/sessions?archived=false&keyword=' + encodeURIComponent(keyword),
    );
    return list.find((row) => row.id === sid);
  };
  assert.equal((await search('EXAMPLE'))?.searchSnippet, 'example');
  assert.equal((await search('synthetic'))?.searchSnippet, null);
  assert(!('searchSnippet' in (await search(''))!));
  await h.db.query(
    "UPDATE website_ai_turns SET question='First a+b? 13800138000',answer='Later A+B?' WHERE session_id=$1 AND seq=2",
    [sid],
  );
  assert.equal(
    (await search('a+b?'))?.searchSnippet,
    'First a+b? [联系方式已隐藏]',
  );
  await h.db.query(
    "UPDATE website_kb_entries SET state='disabled', published=NULL WHERE id=$1",
    [kid],
  );
  assert.equal(await search('example'), undefined);
  assert.equal(
    (await search('a+b?'))?.searchSnippet,
    'First a+b? [联系方式已隐藏]',
  );
}

async function checkUsage(manager: Actor, a: Actor, b: Actor) {
  const path = base + '/usage?view=';
  async function get(view: string, filter = '') {
    const result = await h.call<{
      list: UsageRow[];
      total: number;
      summary: UsageMetrics;
    }>(manager, 'GET', path + view + filter);
    assert.doesNotMatch(
      JSON.stringify(result),
      /测试客人|普通交流|测试完成|秘密标题|秘密提问|秘密回答|秘密密钥|synthetic\.workspace|local-simulation|"(title|question|answer|prompt|content|usage|encrypted_key|apiKey|maskedKey)":/,
    );
    return result;
  }
  await h.call(a, 'GET', path + 'people', undefined, 403, 'AUTH_FORBIDDEN');
  await h.call(
    manager,
    'GET',
    path + 'people&features=assistant,daily',
    undefined,
    400,
    'VALIDATION_ERROR',
  );
  const core = [
    'review',
    'language',
    'suggestion',
    'translation',
    'tripCard',
    'assistant',
  ];
  const empty = await get('features', '&to=1999-01-01');
  assert.equal(empty.total, 6);
  assert.deepEqual(
    empty.list.map((r) => r.key),
    core,
  );
  for (const row of [...empty.list, empty.summary]) {
    assert.equal(row.cacheHitRate, null);
    assert.equal(row.inputCost, null);
    assert.equal(row.records, 0);
    assert.equal(row.calls, 0);
    assert.equal(row.input, 0);
    assert.equal(row.output, 0);
    assert.equal(row.tokens, 0);
    assert.equal(row.cost, '0');
    assert.equal(row.missingCost, 0);
    assert.equal(row.missingUsage, 0);
  }
  const paid = randomUUID(),
    free = randomUUID(),
    unused = randomUUID(),
    turn = randomUUID();
  await h.db.query("UPDATE users SET nickname='测试计调' WHERE id=$1", [a.id]);
  await h.db.query(
    `INSERT INTO website_ai_sessions(id,owner_id,identity_id,scope,title)
   VALUES ($1,$2,$3,'website','秘密标题'),($4,$5,$6,'website','免费'),($7,$5,$6,'website','空白')`,
    [paid, a.id, a.identityId, free, b.id, b.identityId, unused],
  );
  await h.db.query(
    `INSERT INTO website_ai_turns(id,session_id,seq,kind,question,answer,state)
    VALUES($1,$2,1,'chat','秘密提问','秘密回答','done')`,
    [turn, paid],
  );
  const day = '&from=2099-01-02&to=2099-01-02';
  const both = '&features=assistant,knowledge';
  const start = '2099-01-01T16:00:00Z';
  const end = '2099-01-02T16:00:00Z';
  async function add(
    feature: string,
    at: string,
    cost: number | null | undefined,
    actor?: Actor,
    session?: string,
    turnId?: string,
  ) {
    await h.db.query(
      `INSERT INTO website_ai_calls(id,started_at,elapsed_ms,user_id,session_id,turn_id,feature,step,model,outcome,retry,usage)
      VALUES(gen_random_uuid(),$1,12,$2,$3,$4,$5,'generate','fixture','success',0,$6)`,
      [
        at,
        actor?.id,
        session,
        turnId,
        feature,
        cost === undefined
          ? null
          : {
              input: 10,
              output: 5,
              total: 15,
              estimatedCost: cost,
              apiKey: '秘密密钥',
            },
      ],
    );
  }
  await add('assistant', start, 0.0004, a, paid, turn);
  await add('assistant', start, 0, b, free);
  await add('assistant', start, undefined, b, free);
  await add('knowledge', '2099-01-02T15:59:59.999Z', 0.002);
  for (const feature of core.slice(0, 5)) await add(feature, start, 1, b);
  await add('knowledge', end, null);
  await add('check', end, undefined);
  // The pre-installation detail and pre-cutover card must not duplicate historical usage.
  await add('language', '2020-01-01T00:00:00Z', 1, b);
  await add('tripCard', '2020-01-01T00:00:00Z', 1, b);
  await h.db.query(
    `INSERT INTO website_language_tasks
    (identity_id,actor_id,actor_name,username,request_id,mode,direction,input,model,usage,failure,status,created_at)
    VALUES ($1,$2,'fixture','fixture',gen_random_uuid(),'translate','auto','秘密提问','deepseek-flash',
    '{"total":15,"input":10,"output":5,"estimatedCost":0.015,"unitRatesPerMillion":[0.02,1,4],"cacheHit":6}','fixture','failed','2020-01-01T00:00:00Z')`,
    [b.identityId, b.id],
  );
  const historical = await get('features', '&from=2020-01-01&to=2020-01-01');
  assert.equal(historical.summary.tokens, 215);
  assert.equal(historical.summary.cacheHitRate, 0.6);
  assert.equal(historical.summary.cacheMiss, 4);
  assert.equal(historical.summary.inputCost, '0.01498');
  assert.equal(historical.summary.outputCost, '0.00002');
  assert.equal(historical.summary.unallocatedCost, '0.01');
  assert.equal(historical.summary.calls, 1);
  assert.equal(historical.summary.records, 2);
  assert.equal((await get('people', '&to=1999-01-01')).total, 0);
  // Two differently sized requests, a vector call and a mixed-rate legacy total.
  await h.db.query(`
    INSERT INTO website_ai_calls(id,started_at,elapsed_ms,feature,step,model,outcome,retry,usage)
    SELECT gen_random_uuid(),'2098-01-01T05:00:00Z',10,'assistant','generate',model,'success',0,payload::jsonb
    FROM (VALUES
      ('deepseek-flash','{"input":10,"cacheHit":0,"output":5,"total":15,"unitRatesPerMillion":[0.02,1,4],"estimatedCost":0.00003}'),
      ('deepseek-flash','{"input":90,"cacheHit":80,"output":10,"total":100,"unitRatesPerMillion":[0.04,2,8],"estimatedCost":0.0001032}'),
      ('vector','{"input":200,"output":0,"total":200,"estimatedCost":0.000105}'),
      ('mixed','{"input":70,"output":10,"total":80,"unitRatesPerMillion":[],"estimatedCost":0.001}')
    ) AS samples(model,payload)`);
  const period = '&from=2098-01-01&to=2098-01-01';
  for (const view of ['features', 'day', 'month', 'models', 'calls']) {
    const report = await get(view, period);
    assert.equal(report.summary.cacheHit, 80);
    assert.equal(report.summary.cacheMiss, 20);
    assert.equal(report.summary.cacheHitRate, 0.8);
    assert.equal(report.summary.inputCost, '0.0001382');
    assert.equal(report.summary.outputCost, '0.0001');
    assert.equal(report.summary.unallocatedCost, '0.001');
    if (view === 'models') {
      assert.equal(
        report.list.find((r) => r.key === 'vector')?.cacheHitRate,
        null,
      );
      assert.equal(
        report.list.find((r) => r.key === 'deepseek-flash')?.inputCost,
        '0.0000332',
      );
    }
    if (view === 'calls') {
      assert.equal(report.list.find((r) => r.input === 10)?.cacheHitRate, 0);
      assert.equal(
        report.list.find((r) => r.input === 90)?.outputCost,
        '0.00008',
      );
    }
  }
  const overview = await get('features', day);
  assert.equal(overview.summary.calls, 9);
  assert.equal(overview.summary.cost, '5.0024');
  assert.deepEqual(
    overview.list.map((r) => r.key),
    [...core, 'knowledge'],
  );
  const missing = await get('features', '&from=2099-01-03');
  assert.deepEqual(
    missing.list.map((r) => r.key),
    [...core, 'knowledge', 'check'],
  );
  assert.equal(missing.list[6].tokens, 15);
  assert.equal(missing.list[6].missingUsage, 0);
  assert.equal(missing.list[6].cost, null);
  assert.equal(missing.list[6].missingCost, 1);
  for (const row of [
    missing.list[7],
    (await get('features', '&feature=check&from=2099-01-03')).summary,
  ]) {
    assert.deepEqual(
      [
        row.input,
        row.output,
        row.tokens,
        row.cost,
        row.missingUsage,
        row.missingCost,
      ],
      [null, null, null, null, 1, 1],
    );
  }
  const filtered = await get('features', day + both);
  assert.deepEqual(
    filtered.list.map((r) => r.key),
    ['assistant', 'knowledge'],
  );
  assert.equal(filtered.summary.calls, 4);
  assert.equal(filtered.summary.tokens, 45);
  assert.equal(filtered.summary.cost, '0.0024');
  assert.equal(filtered.summary.missingCost, 1);
  assert.equal(filtered.summary.missingUsage, 1);
  assert.deepEqual(
    (await get('features', both)).list.map((r) => r.key),
    ['assistant', 'knowledge'],
  );
  for (const view of ['people', 'sessions']) {
    const page = await get(view, day + '&feature=assistant&pageSize=1');
    assert.equal(page.total, 1);
    assert.equal(page.list.length, 1);
    assert.equal(page.list[0].key, view === 'people' ? a.id : paid);
    assert.equal(page.list[0].calls, 1);
    assert.equal(page.list[0].cost, '0.0004');
    if (view === 'sessions') assert.equal(page.list[0].ownerName, '测试计调');
    const next = await get(view, day + '&feature=assistant&pageSize=1&page=2');
    assert.equal(next.total, 1);
    assert.deepEqual(next.list, []);
  }
  assert.equal((await get('sessions', '&sessionId=' + unused)).total, 0);
  for (const view of [
    'people',
    'sessions',
    'calls',
    'turns',
    'day',
    'month',
    'models',
  ]) {
    const noCost = await get(view, day + '&feature=assistant&userId=' + b.id);
    assert.equal(noCost.total, 0);
    assert.deepEqual(noCost.list, []);
    assert.equal(noCost.summary.missingCost, 1);
  }
  const calls = await get('calls', day + both);
  assert.equal(calls.list[1].cost, '0.0004');
  assert.equal(calls.total, 2);
  assert.deepEqual(
    calls.list.map((r) => [r.feature, r.actorName]),
    [
      ['knowledge', null],
      ['assistant', '测试计调'],
    ],
  );
  await h.db.query("UPDATE users SET nickname='' WHERE id=$1", [a.id]);
  const [user] = await h.db.query<{ username: string }[]>(
    'SELECT username FROM users WHERE id=$1',
    [a.id],
  );
  assert.equal(
    (await get('sessions', '&sessionId=' + paid)).list[0].ownerName,
    user.username,
  );
}

async function checkBilling(
  admin: Actor,
  manager: Actor,
  settings: ReviewSettings,
) {
  const root = '/website/ai-reviews/settings';
  const path = base + '/usage?view=features';
  type Option = {
    provider: string;
    id: string;
    current: boolean;
    suffix: string;
    activatedAt: string | null;
  };
  async function report(filter = '') {
    const result = await h.call<{
      billingKeys: Option[];
      summary: UsageMetrics;
    }>(manager, 'GET', path + filter);
    assert.doesNotMatch(
      JSON.stringify(result),
      /fingerprint|synthetic|local-simulation|private-/,
    );
    return result;
  }
  async function rotate(apiKey: string) {
    const { version, model, prompt } = await settings.current();
    await h.call(admin, 'PUT', root, {
      version,
      model,
      prompt,
      apiKey,
      enabled: true,
      translationEnabled: false,
      polishEnabled: false,
      suggestionEnabled: false,
      messageTranslationEnabled: false,
    });
  }
  const keyA = 'private-first-abcd',
    keyB = 'private-second-abcd';
  const bill = (key: string) =>
    measured(
      h.db,
      'deepseek-flash',
      { feature: 'check' },
      () =>
        Promise.resolve({
          usage: { total: 7, input: 5, output: 2, estimatedCost: 0.01 },
        }),
      settings.billingKey('deepseek', key),
    );
  await settings.onApplicationBootstrap();
  await settings.onApplicationBootstrap();
  assert.equal((await report()).billingKeys.filter((k) => k.current).length, 2);
  await rotate(keyA);
  const first = (await report()).billingKeys.find(
    (k) => k.provider === 'deepseek' && k.current,
  )!;
  await bill(keyB);
  assert.equal((await report('&keyId=' + first.id)).summary.tokens, 0);
  await rotate(keyA);
  assert.equal(
    (await report()).billingKeys.find((k) => k.id === first.id)?.activatedAt,
    first.activatedAt,
  );
  await rotate(keyB);
  await bill(keyA);
  const current = await report('&provider=deepseek&keyId=current');
  const second = current.billingKeys.find(
    (k) => k.provider === 'deepseek' && k.current,
  )!;
  assert.notEqual(first.id, second.id);
  assert.equal(first.suffix, second.suffix);
  assert.equal(current.summary.tokens, 7);
  assert.equal((await report('&keyId=' + first.id)).summary.tokens, 7);
  assert.equal(
    (await report('&provider=bailian&keyId=' + first.id)).summary.tokens,
    0,
  );
  assert.equal(
    (await report('&keyId=history')).summary.tokens! +
      (await report('&keyId=current')).summary.tokens!,
    (await report()).summary.tokens,
  );
  assert.equal(
    (await report('&to=2020-01-01&keyId=unassigned&provider=deepseek')).summary
      .tokens,
    215,
  );
  // Old calls on opposite sides of the confirmed change remain with the original key.
  await h.db.query(
    "UPDATE website_ai_keys SET inferred_from='2026-12-29 14:16:03.970+08',registered_at='2026-12-29 16:00+08' WHERE id=$1",
    [second.id],
  );
  await h.db.query(`
    INSERT INTO website_ai_calls(id,started_at,elapsed_ms,feature,step,model,outcome,retry,usage)
    SELECT gen_random_uuid(),stamp::timestamptz,100,'check','generate','deepseek-flash','success',0,'{"total":11,"input":8,"output":3,"estimatedCost":0.01}'
    FROM (VALUES ('2026-12-29 14:16:03.969+08'),('2026-12-29 14:16:03.970+08')) t(stamp)`);
  assert.equal((await report('&keyId=' + second.id)).summary.tokens, 18);
  await rotate(keyA);
  assert.equal(
    (await report('&provider=deepseek&keyId=current')).summary.tokens,
    7,
  );
  assert.equal((await report('&keyId=' + second.id)).summary.tokens, 18);
  const vectors = await report('&provider=bailian&keyId=current');
  assert(vectors.summary.calls > 0);
  await h.call(
    manager,
    'GET',
    path + '&provider=other',
    undefined,
    400,
    'VALIDATION_ERROR',
  );
  await h.call(
    manager,
    'GET',
    path + '&keyId=abcd',
    undefined,
    400,
    'VALIDATION_ERROR',
  );
}

function dialogue(body: string) {
  const { messages } = JSON.parse(body) as {
    messages: { role: string; content: string }[];
  };
  assert.equal(messages[0].role, 'system');
  return messages.slice(1).map(({ role, content }) => ({
    role,
    data: JSON.parse(content) as Record<string, unknown>,
  }));
}

function checkCityDays(days: WebsiteItinerary['days'], count: number) {
  assert.deepEqual(
    days.map((d) => d.dayNumber),
    Array.from({ length: count }, (_, i) => i + 1),
  );
  for (const day of days) {
    for (const entries of [
      day.items,
      day.legs,
      day.hotels,
      day.meals,
      day.services,
      day.eventOrder,
    ])
      assert.deepEqual(entries, []);
    assert.equal(day.guideLanguage, '');
    assert(!day.internalRemark);
  }
}

async function checkFormMessages(
  a: Actor,
  b: Actor,
  stub: { inputs: string[]; output?: object },
) {
  const { inputs } = stub;
  const forms = base + '/forms';
  const sessionId = (await h.call(a, 'POST', base + '/sessions', {}, 201)).id;
  const question = '云南游，想核对一下路线';
  const answer = '建议先游昆明，再去大理和丽江。';
  const note =
    '第一天在翠湖和昆明周边玩玩 第二天-第四天在大理 第四天-第七天在丽江 第八天返回昆明 送机';
  const turnId = randomUUID(),
    failed = randomUUID(),
    ignored = randomUUID();
  await h.db.query(
    `INSERT INTO website_ai_turns(id,session_id,seq,kind,question,answer,state)
     VALUES ($1,$2,1,'chat',$3,$4,'done'),($5,$2,2,'chat','未选择的提问','未选择的回复','done'),
       ($6,$2,3,'chat','发送失败','请重试','failed')`,
    [turnId, sessionId, question, answer, ignored, failed],
  );
  await h.db.query('UPDATE website_ai_sessions SET rounds=3 WHERE id=$1', [
    sessionId,
  ]);
  const cities = ['昆明', '大理', '丽江'].map((nameZh, i) => ({
    id: randomUUID(),
    nameZh,
    nameEn: ['Kunming', 'Dali', 'Lijiang'][i],
    resourceId: null,
    status: 'enabled',
  }));
  const attraction = {
    id: randomUUID(),
    cityId: cities[0].id,
    resourceId: null,
    parentId: null,
    status: 'enabled',
    nameZh: '翠湖',
    nameEn: 'Green Lake',
    kind: 'attraction',
    chargeable: false,
    price: '0.00',
    descriptionZh: '',
    descriptionEn: '',
    recommendedMonths: [],
  };
  await h.db.query(
    `UPDATE website_config_versions SET config=jsonb_set(jsonb_set(config,'{cities}',$1),'{attractions}',$2)
     WHERE version=(SELECT version FROM website_config_current WHERE business_unit='website')`,
    [JSON.stringify(cities), JSON.stringify([attraction])],
  );
  const user = { turnId, role: 'user' },
    ai = { turnId, role: 'assistant' };
  const start = (messages: unknown[]) => ({
    sessionId,
    requestId: randomUUID(),
    messages,
  });
  const invalid = (messages: unknown[]) =>
    h.call(a, 'POST', forms, start(messages), 400, 'VALIDATION_ERROR');
  for (const selection of [
    [],
    [ai, ai],
    [ai, { ...ai, turnId: ai.turnId.toUpperCase() }],
    [user, user],
    [{ ...ai, turnId: failed }],
    [{ ...ai, turnId: randomUUID() }],
    [{ ...ai, content: '伪造文本' }],
    [{ ...user, role: 'system' }],
  ])
    await invalid(selection);
  await h.call(b, 'POST', forms, start([ai]), 404, 'NOT_FOUND');
  const another = await h.call(a, 'POST', base + '/sessions', {}, 201);
  await h.call(
    a,
    'POST',
    forms,
    { ...start([ai, user]), sessionId: another.id },
    400,
    'VALIDATION_ERROR',
  );
  const onlyAI = await h.call<Task>(a, 'POST', forms, start([ai]), 201);
  assert.deepEqual(onlyAI.payload.original, [answer]);
  assert(!inputs.at(-1)?.includes(question));
  assert(inputs.at(-1)?.includes(answer));
  await invalid([{ turnId: onlyAI.id, role: 'assistant' }]);
  const body = start([ai, user]);
  const task = await h.call<Task>(a, 'POST', forms, body, 201);
  const path = forms + '/' + task.id;
  assert.equal(task.state, 'incomplete');
  assert.deepEqual(task.payload.original, [question, answer]);
  assert(!inputs.at(-1)?.includes('未选择'));
  await h.call(
    a,
    'POST',
    path + '/confirm',
    { version: 1, confirm: true },
    409,
    'CONFLICT',
  );
  const updates = {
    action: 'correct',
    version: 1,
    requestId: randomUUID(),
    note,
    patch: {
      customerName: '核对样例',
      country: '马来西亚',
      plannedDays: 8,
      pax: 3,
      requirements: '昆明大理丽江八天',
      days: [
        {
          number: 6,
          depart: 'Lijiang',
          end: '丽江',
          overnight: '丽江',
        },
      ],
    },
  };
  const questions = [
    '航班号是多少？',
    '是否要提前安排交通？',
    '航班号是多少？',
  ];
  stub.output = {
    days: [
      { number: 1, city: '昆明', visits: [{ name: '翠湖' }] },
      { number: 2, through: 4, city: '大理' },
      { number: 4, through: 7, city: '丽江' },
      {
        number: 8,
        departCity: '丽江',
        endCity: '昆明',
        transport: [
          {
            name: '送机',
            mode: 'other',
            fromCity: '昆明',
            toCity: '昆明',
            dropoff: true,
          },
        ],
      },
    ],
    text: questions.join('\n'),
  };
  const calls = inputs.length;
  const ready = await h.call<Task>(a, 'PUT', path, updates);
  assert.equal(
    ready.state,
    'ready',
    JSON.stringify(ready.payload.preview.issues),
  );
  assert.equal(inputs.length, calls + 1);
  assert(inputs.at(-1)?.includes(note));
  assert(inputs.at(-1)?.includes(question));
  assert(inputs.at(-1)?.includes(answer));
  assert(!inputs.at(-1)?.includes('未选择'));
  assert(!inputs.at(-1)?.includes('核对样例'));
  assert.deepEqual(ready.payload.preview.questions, [questions.join('\n')]);
  assert.deepEqual(ready.payload.corrections, [note]);
  assert.deepEqual(ready.payload.original, [question, answer]);
  assert.equal(ready.payload.fields.requirements, updates.patch.requirements);
  assert.deepEqual(ready.payload.preview.coveredDays, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert(ready.payload.preview.changes.some((s) => s.includes('大理 → 丽江')));
  assert.deepEqual((await h.call<Task>(a, 'GET', path)).payload, ready.payload);
  assert.equal((await h.call<Task>(a, 'PUT', path, updates)).version, 2);
  await h.call(
    a,
    'PUT',
    path,
    { action: 'correct', version: 2, requestId: randomUUID(), patch: {} },
    400,
    'VALIDATION_ERROR',
  );
  const edited = await h.call<Task>(a, 'PUT', path, {
    version: 2,
    action: 'correct',
    requestId: randomUUID(),
    patch: {
      days: [{ ...ready.payload.fields.days![2], overnight: '大理' }],
    },
  });
  assert.equal(edited.version, 3);
  assert.deepEqual(edited.payload.preview.questions, [questions.join('\n')]);
  assert.equal(edited.state, 'ready');
  assert.deepEqual(edited.payload.corrections, [note]);
  assert.equal(inputs.length, calls + 1);
  await h.call(
    a,
    'POST',
    path + '/confirm',
    { version: 2, confirm: true },
    409,
    'CONFLICT',
  );
  const save = () =>
    h.call<Task>(
      a,
      'POST',
      path + '/confirm',
      { version: 3, confirm: true },
      201,
    );
  const [saved, retry] = await Promise.all([save(), save()]);
  assert.deepEqual(saved.result, retry.result);
  const inquiry = await h.call<{
    status: string;
    plannedDays: number;
    pax: number;
    requirements: string;
  }>(a, 'GET', '/website/inquiries/' + saved.result.inquiryId);
  assert.equal(inquiry.status, 'planning');
  assert(!JSON.stringify(inquiry).includes(questions[0]));
  assert.equal(inquiry.plannedDays, 8);
  assert.equal(inquiry.pax, 3);
  assert.equal(
    inquiry.requirements,
    '【计调整理】' + updates.patch.requirements,
  );
  const restored = await h.call<{ results: Task['result'][] }>(
    a,
    'GET',
    base + '/sessions/' + sessionId,
  );
  assert.deepEqual(restored.results, [
    {
      ...saved.result,
      duration: 8,
      startDate: null,
      serviceDates: null,
      status: 'draft',
      hotelNights: 0,
    },
  ]);
  for (const keyword of [saved.result.code, saved.result.itineraryCode]) {
    const path = base + '/sessions?keyword=' + encodeURIComponent(keyword);
    const page = await h.call<{
      list: { id: string; searchSnippet: string }[];
    }>(a, 'GET', path);
    assert.equal(
      page.list
        .find((row) => row.id === sessionId)
        ?.searchSnippet?.includes(keyword),
      true,
    );
    assert.equal((await h.call<{ total: number }>(b, 'GET', path)).total, 0);
  }
  const plan = await h.call<WebsiteItinerary>(
    a,
    'GET',
    '/website/itineraries/' + saved.result.itineraryId,
  );
  assert.equal(plan.status, 'draft');
  assert(!JSON.stringify(plan).includes(questions[0]));
  const quotation = await h.call<WebsitePreview>(
    a,
    'GET',
    '/website/itineraries/' + saved.result.itineraryId + '/preview',
  );
  assert(
    quotation.issues.some(
      (issue) =>
        issue.code === 'ITINERARY_INVALID' &&
        issue.severity === 'ERROR' &&
        issue.message === '行程引用的配置城市不可用',
    ),
  );
  assert.deepEqual(
    plan.days.map((d) => d.endCityId),
    [0, 1, 1, 2, 2, 2, 2, 0].map((i) => cities[i].id),
  );
  checkCityDays(plan.days, 8);
  assert.equal(plan.days[2].overnightCityId, cities[1].id);
  assert.equal(plan.days[3].departCityId, cities[1].id);
  assert.equal(plan.days[5].overnightCityId, cities[2].id);
  assert.equal(plan.days[5].departCityId, cities[2].id);
  const oldPath = forms + '/' + onlyAI.id;
  const missing = await h.call<Task>(a, 'PUT', oldPath, {
    action: 'correct',
    version: 1,
    requestId: randomUUID(),
    patch: { plannedDays: 8 },
  });
  assert.deepEqual(missing.payload.preview.coveredDays, []);
  assert(!missing.payload.preview.issues.some((s) => s.includes('D1')));
  const cleared = await h.call<Task>(a, 'PUT', oldPath, {
    action: 'correct',
    version: 2,
    requestId: randomUUID(),
    patch: { plannedDays: null },
  });
  assert(cleared.payload.preview.issues.includes('请确认服务天数'));
  assert(!cleared.payload.preview.issues.some((s) => s.includes('D1')));
  const beforeExpiry = await h.call<Task>(a, 'PUT', oldPath, {
    action: 'correct',
    version: cleared.version,
    requestId: randomUUID(),
    patch: {
      customerName: '测试',
      country: '马来西亚',
      plannedDays: 2,
      days: [
        { number: 1, depart: '昆明', end: '昆明' },
        { number: 2, depart: '昆明', end: '大理' },
      ],
    },
  });
  assert.equal(beforeExpiry.state, 'ready');
  // 旧引用失效后，预览、重新选择和提交都不能再取用回复，允许取消原任务。
  await h.db.query('UPDATE website_ai_turns SET refs=$2 WHERE id=$1', [
    turnId,
    [randomUUID()],
  ]);
  await invalid([ai]);
  const blocked = await h.call<Task>(a, 'GET', oldPath);
  assert.equal(blocked.state, 'invalidated');
  assert.equal(blocked.payload, null);
  await h.call(
    a,
    'GET',
    recordPath(sessionId, onlyAI.id),
    undefined,
    404,
    'NOT_FOUND',
  );
  await h.call(
    a,
    'PUT',
    oldPath,
    { ...updates, version: beforeExpiry.version, requestId: randomUUID() },
    409,
    'CONFLICT',
  );
  await h.call(
    a,
    'POST',
    oldPath + '/confirm',
    { version: beforeExpiry.version, confirm: true },
    409,
    'CONFLICT',
  );
  await h.call(a, 'PUT', oldPath, {
    version: beforeExpiry.version,
    action: 'cancel',
  });
}

async function checkPartialSchedule(
  a: Actor,
  stub: { output?: object },
  withCity: boolean,
) {
  const sessionId = (await h.call(a, 'POST', base + '/sessions', {}, 201)).id;
  const turnId = randomUUID();
  await h.db.query(
    "INSERT INTO website_ai_turns(id,session_id,seq,kind,question,answer,state) VALUES ($1,$2,1,'chat',$3,'','done')",
    [
      turnId,
      sessionId,
      withCity
        ? '客户称呼：测试样例，来自马来西亚，三天，第二天去大理，其余待定。'
        : '客户称呼：测试样例，来自马来西亚，三天，城市待定，需要专车和英语导游。',
    ],
  );
  await h.db.query('UPDATE website_ai_sessions SET rounds=1 WHERE id=$1', [
    sessionId,
  ]);
  const questions = [
    withCity ? '第一天和第三天怎么安排？' : '想去哪几座城市？',
  ];
  stub.output = {
    plannedDays: 3,
    country: '马来西亚',
    requirements: withCity ? '三天，第二天在大理。' : '三天，专车和英语导游。',
    ...(withCity && {
      days: [{ number: 2, city: '大理', visits: [{ name: '客人指定的小店' }] }],
    }),
    text: questions.join('\n'),
  };
  const task = await h.call<Task>(
    a,
    'POST',
    base + '/forms',
    {
      requestId: randomUUID(),
      sessionId,
      messages: [{ turnId, role: 'user' }],
    },
    201,
  );
  assert.equal(
    task.state,
    'ready',
    JSON.stringify(task.payload.preview.issues),
  );
  assert.deepEqual(task.payload.preview.questions, questions);
  assert.deepEqual(task.payload.preview.coveredDays, withCity ? [2] : []);
  const saved = await h.call<Task>(
    a,
    'POST',
    base + '/forms/' + task.id + '/confirm',
    { version: task.version, confirm: true },
    201,
  );
  const plan = await h.call<WebsiteItinerary>(
    a,
    'GET',
    '/website/itineraries/' + saved.result.itineraryId,
  );
  assert.equal(plan.duration, 3);
  checkCityDays(plan.days, 3);
  for (const row of plan.days) {
    const hasCity = withCity && row.dayNumber === 2;
    assert.equal(Boolean(row.departCityId), hasCity);
    assert.equal(Boolean(row.endCityId), hasCity);
    assert.deepEqual(row.viaCityIds, []);
    assert(!row.overnightCityId);
  }
  assert(!JSON.stringify(plan).includes(questions[0]));
}

async function checkLaterDuration(
  a: Actor,
  stub: { inputs: string[]; output?: object },
) {
  const sessionId = (await h.call(a, 'POST', base + '/sessions', {}, 201)).id;
  const turnId = randomUUID();
  await h.db.query(
    "INSERT INTO website_ai_turns(id,session_id,seq,kind,question,answer,state) VALUES ($1,$2,1,'chat',$3,'','done')",
    [
      turnId,
      sessionId,
      '客户称呼：测试样例，马来西亚客人，全程都在昆明，需要专车和英语导游。',
    ],
  );
  await h.db.query('UPDATE website_ai_sessions SET rounds=1 WHERE id=$1', [
    sessionId,
  ]);
  stub.output = {
    country: 'Malaysia',
    requirements: '昆明全程用车和英语导游',
    letters: [
      { id: 1, first: '马来西亚客人', last: '英语导游。' },
      { id: 1, first: '全程都在昆明', last: '英语导游。' },
    ],
    text: '几天？',
  };
  const first = await h.call<Task>(
    a,
    'POST',
    base + '/forms',
    {
      sessionId,
      requestId: randomUUID(),
      messages: [{ turnId, role: 'user' }],
    },
    201,
  );
  assert.equal(first.state, 'incomplete');
  assert(!first.payload.fields.days?.length);
  assert.deepEqual(first.payload.preview.questions, ['几天？']);
  assert.equal(first.payload.fields.originalMessage, undefined);
  const options = first.payload.letterOptions?.map(({ id, start, end }) =>
    first.payload.original[id - 1].slice(start, end),
  );
  assert.deepEqual(options, [
    '马来西亚客人，全程都在昆明，需要专车和英语导游。',
    '全程都在昆明，需要专车和英语导游。',
  ]);
  const calls = stub.inputs.length;
  const manual = await h.call<Task>(a, 'PUT', base + '/forms/' + first.id, {
    action: 'correct',
    requestId: randomUUID(),
    version: first.version,
    patch: { plannedDays: 3, originalMessage: options[1] },
  });
  assert.equal(stub.inputs.length, calls);
  assert(!manual.payload.fields.days?.length);
  checkCityDays(manual.payload.preview.plan.days, 3);
  assert.deepEqual(manual.payload.preview.questions, ['几天？']);
  assert.equal(manual.payload.letterOptions, undefined);
  assert.equal(manual.payload.fields.originalMessage, options[1]);
  stub.output = {
    letters: [{ id: 1, first: '马来西亚客人', last: '英语导游。' }],
    days: [
      {
        number: 1,
        through: 3,
        city: '昆明',
        guide: '英语',
        transport: [
          {
            name: '专车',
            mode: 'private_vehicle',
            fromCity: '昆明',
            toCity: '昆明',
          },
        ],
      },
    ],
  };
  const next = await h.call<Task>(a, 'PUT', base + '/forms/' + first.id, {
    action: 'correct',
    requestId: randomUUID(),
    version: manual.version,
    note: '三天，按之前说的安排。',
  });
  assert.equal(
    next.state,
    'ready',
    JSON.stringify(next.payload.preview.issues),
  );
  assert.equal(stub.inputs.length, calls + 1);
  assert(stub.inputs.at(-1)?.includes('几天？'));
  assert(stub.inputs.at(-1)?.includes('全程都在昆明'));
  assert.equal(next.payload.fields.days!.length, 3);
  assert.equal(next.payload.fields.originalMessage, options[1]);
  assert.deepEqual(next.payload.letterOptions, [
    first.payload.letterOptions![0],
  ]);
  for (const day of next.payload.fields.days!) {
    assert.equal(day.depart, '昆明');
    assert.equal(day.end, '昆明');
    assert.deepEqual(Object.keys(day).sort(), [
      'depart',
      'end',
      'number',
      'overnight',
      'via',
    ]);
  }
  checkCityDays(next.payload.preview.plan.days, 3);
  const url = base + '/forms/' + first.id;
  const typed = structuredClone(next.payload.fields.days![0]);
  typed.overnight = '大理';
  const question = '第二天在哪里过夜？\n第二天在哪里过夜？';
  stub.output = {
    days: [
      { number: 1, endCity: '大理', overnight: '昆明' },
      { number: 2, departCity: '大理' },
    ],
    text: question,
  };
  const corrected = await h.call<Task>(a, 'PUT', url, {
    action: 'correct',
    requestId: randomUUID(),
    version: next.version,
    note: '第一天到大理，第二天从大理出发',
    patch: { days: [typed] },
  });
  const reopened = await h.call<Task>(a, 'GET', url);
  assert.deepEqual(reopened.payload, corrected.payload);
  assert.deepEqual(reopened.payload.previousFields?.days?.[0], typed);
  assert.deepEqual(reopened.payload.preview.questions, [question]);
  assert.deepEqual(reopened.payload.fields.days![0], { ...typed, end: '大理' });
  assert.equal(reopened.payload.fields.days![1].depart, '大理');
  assert.equal(reopened.payload.previousFields?.days?.[1].depart, '昆明');
  assert(!stub.inputs.at(-1)?.includes('private_vehicle'));
  assert.equal(stub.inputs.length, calls + 2);
  const restored = await h.call<Task>(a, 'PUT', url, {
    action: 'correct',
    requestId: randomUUID(),
    version: corrected.version,
    patch: { days: [next.payload.fields.days![1]] },
  });
  assert.equal(stub.inputs.length, calls + 2);
  assert.equal(restored.payload.previousFields, undefined);
  assert.deepEqual(
    restored.payload.fields.days![1],
    next.payload.fields.days![1],
  );
  assert.deepEqual(restored.payload.preview.questions, [question]);
  assert.deepEqual(restored.payload.letterOptions, next.payload.letterOptions);
  const accepted = await h.call<Task>(a, 'PUT', url, {
    action: 'correct',
    requestId: randomUUID(),
    version: restored.version,
    patch: { originalMessage: options[0] },
  });
  assert.equal(accepted.payload.fields.originalMessage, options[0]);
  assert.equal(accepted.payload.letterOptions, undefined);
  assert.deepEqual(accepted.payload.fields.days, restored.payload.fields.days);
  assert.deepEqual(accepted.payload.preview.questions, [question]);
  assert.equal(stub.inputs.length, calls + 2);
  await h.call(a, 'PUT', url, {
    action: 'cancel',
    version: accepted.version,
  });
}

async function checkTravelEntry(
  a: Actor,
  b: Actor,
  stub: { inputs: string[]; output?: object; noBalance?: boolean },
) {
  const config = await h.get(WebsiteService).config(h.db.manager, 'website');
  const [origin, target] = config.cities;
  const sessionId = (
    await h.call(
      a,
      'POST',
      base + '/sessions',
      { title: '手动命名的行程' },
      201,
    )
  ).id;
  const original =
    "Hi, I'm Lina Carter from Malaysia. 4-star hotels. Contact lc@example.test.";
  const change = 'We leave at 19:45.';
  const turnId = randomUUID(),
    latest = randomUUID();
  await h.db.query(
    `INSERT INTO website_ai_turns(id,session_id,seq,kind,question,answer,state)
    VALUES ($1,$2,1,'chat',$3,'旧版 18:30','done'),($4,$2,2,'chat',$5,'新版 19:45','done')`,
    [
      turnId,
      sessionId,
      '独立站邮件。全程市内用专车，住一晚含早。\n\n' + original,
      latest,
      '客户原话：' + change,
    ],
  );
  await h.db.query('UPDATE website_ai_sessions SET rounds=2 WHERE id=$1', [
    sessionId,
  ]);
  stub.output = {
    requirements: '昆明到大理两日游，备选洱海酒店，返程 19:45。',
    country: 'Malaysia',
    letters: [
      { id: 1, first: 'Hi,', last: '[联系方式已隐藏].' },
      { id: 2, first: 'We leave', last: '19:45.' },
    ],
    contactChannel: 'Email',
    acquisitionSource: '独立站',
    plannedDays: 2,
    startDate: '2027-04-20',
    pax: 2,
    days: [
      {
        number: 1,
        departCity: origin.nameZh,
        endCity: target.nameZh,
        overnight: target.nameZh,
      },
      { number: 2, city: target.nameZh },
    ],
  };
  const task = await h.call<Task>(
    a,
    'POST',
    base + '/forms',
    {
      requestId: randomUUID(),
      sessionId,
      messages: [
        { turnId: latest, role: 'assistant' },
        { turnId, role: 'user' },
        { turnId: latest, role: 'user' },
      ],
    },
    201,
  );
  const path = base + '/forms/' + task.id;
  const input = stub.inputs.at(-1)!;
  assert.doesNotMatch(input, /Lina Carter|lc@example|18:30/);
  assert.match(input, /19:45/);
  assert.equal(
    task.state,
    'ready',
    JSON.stringify(task.payload.preview.issues),
  );
  const f = task.payload.fields;
  assert.equal(f.originalMessage, original + '\n\n' + change);
  assert.equal(f.customerName, 'Lina Carter');
  assert.equal(f.country, '马来西亚');
  assert.equal(f.contactInfo, 'lc@example.test');
  const before = stub.inputs.length;
  const day = structuredClone(f.days![0]);
  assert.deepEqual(day, {
    number: 1,
    depart: origin.nameZh,
    via: [],
    end: target.nameZh,
    overnight: target.nameZh,
  });
  assert.equal(
    task.payload.preview.plan.title,
    origin.nameZh + '、' + target.nameZh + ' 2 日游',
  );
  checkCityDays(task.payload.preview.plan.days, 2);
  const wrongScope = await h.call<Task>(a, 'PUT', path, {
    action: 'correct',
    requestId: randomUUID(),
    version: task.version,
    patch: { destinations: [origin.nameZh] },
  });
  assert.equal(wrongScope.state, 'incomplete');
  assert.equal(wrongScope.payload.preview.locations[0].field, 'destinations');
  const unchanged = await h.call<Task>(a, 'PUT', path, {
    action: 'correct',
    requestId: randomUUID(),
    version: wrongScope.version,
    patch: { destinations: [origin.nameZh, target.nameZh] },
  });
  assert.equal(unchanged.state, 'ready');
  assert.deepEqual(unchanged.payload.fields.days![0], day);
  await h.call(
    a,
    'PUT',
    path,
    {
      action: 'correct',
      requestId: randomUUID(),
      version: unchanged.version,
      patch: { days: [{ ...day, guide: '英语' }] },
    },
    400,
    'VALIDATION_ERROR',
  );
  const fixed = await h.call<Task>(a, 'PUT', path, {
    action: 'correct',
    requestId: randomUUID(),
    version: unchanged.version,
    patch: { days: [{ ...day, overnight: '' }] },
  });
  assert.equal(fixed.state, 'ready');
  assert.equal(stub.inputs.length, before);
  stub.output = { days: [{ number: 1, overnight: target.nameZh }] };
  const revised = await h.call<Task>(a, 'PUT', path, {
    action: 'correct',
    requestId: randomUUID(),
    version: fixed.version,
    note: '第一晚住在大理',
  });
  assert.equal(revised.payload.fields.days![0].overnight, target.nameZh);
  assert.equal(revised.payload.fields.days![0].depart, origin.nameZh);
  assert.equal(revised.payload.fields.originalMessage, f.originalMessage);
  const saved = await h.call<Task>(
    a,
    'POST',
    path + '/confirm',
    { confirm: true, version: revised.version },
    201,
  );
  const inquiry = await h.call<WebsiteInquiry>(
    a,
    'GET',
    '/website/inquiries/' + saved.result.inquiryId,
  );
  assert.equal(inquiry.requirements, f.originalMessage);
  assert.equal(inquiry.internalRemark, f.requirements);
  assert.equal(inquiry.acquisitionSource, '独立站');
  assert.equal(inquiry.contactChannel, 'Email');
  assert.deepEqual(inquiry.destinations, [origin.id, target.id]);
  const { days } = await h.call<WebsiteItinerary>(
    a,
    'GET',
    '/website/itineraries/' + saved.result.itineraryId,
  );
  checkCityDays(days, 2);
  assert.equal(days[0].departCityId, origin.id);
  assert.equal(days[0].endCityId, target.id);
  assert.equal(days[0].overnightCityId, target.id);
  assert.equal(days[1].overnightCityId, null);
  const page = await h.call<{ list: { id: string; searchSnippet: string }[] }>(
    a,
    'GET',
    base + '/sessions?keyword=Lina%20Carter',
  );
  assert.equal(
    page.list.find((row) => row.id === sessionId)?.searchSnippet,
    saved.result.code + ' ' + saved.result.itineraryCode,
  );
  const receipt = () =>
    h.call<{ title: string; results: Task['result'][] }>(
      a,
      'GET',
      base + '/sessions/' + sessionId,
    );
  const current = await receipt();
  assert.equal(current.title, '手动命名的行程');
  assert.deepEqual(current.results, [
    {
      ...saved.result,
      duration: 2,
      startDate: '2027-04-20',
      serviceDates: null,
      status: 'draft',
      hotelNights: 0,
    },
  ]);

  const optional = '第三天在哪座城市？';
  stub.output = {
    country: 'Malaysia',
    plannedDays: 3,
    requirements: '昆明、大理、丽江。',
    days: [
      { number: 1, city: origin.nameZh },
      { number: 3, city: target.nameZh },
    ],
    text: optional,
  };
  const pending = await h.call<Task>(
    a,
    'POST',
    base + '/forms',
    {
      requestId: randomUUID(),
      sessionId,
      messages: [{ turnId, role: 'user' }],
    },
    201,
  );
  const next = base + '/forms/' + pending.id;
  assert.equal(
    pending.state,
    'ready',
    JSON.stringify(pending.payload.preview.issues),
  );
  assert.deepEqual(pending.payload.preview.questions, [optional]);
  checkCityDays(pending.payload.preview.plan.days, 3);
  const update = (task: Task, body: object) =>
    h.call<Task>(a, 'PUT', next, {
      action: 'correct',
      requestId: randomUUID(),
      version: task.version,
      ...body,
    });
  const shortened = await update(pending, { patch: { plannedDays: 2 } });
  assert.equal(shortened.state, 'ready');
  assert.deepEqual(shortened.payload.preview.questions, [optional]);
  checkCityDays(shortened.payload.preview.plan.days, 2);
  assert.equal(shortened.payload.preview.plan.days[1].departCityId, '');
  assert(
    shortened.payload.preview.changes.some(
      (line) => line.includes('第 3 天') && line.includes(target.nameZh),
    ),
  );
  stub.output = {
    plannedDays: 3,
    days: [
      {
        number: 2,
        departCity: origin.nameZh,
        via: ['丽江'],
        endCity: target.nameZh,
      },
    ],
  };
  const included = await update(shortened, {
    note: '还是三天，第二天经丽江去大理。',
  });
  assert(stub.inputs.at(-1)?.includes(optional));
  assert.deepEqual(included.payload.preview.questions, []);
  assert.equal(
    included.state,
    'ready',
    JSON.stringify(included.payload.preview.issues),
  );
  checkCityDays(included.payload.preview.plan.days, 3);
  assert.deepEqual(included.payload.preview.plan.days[1].viaCityIds, [
    config.cities[2].id,
  ]);
  assert.equal(included.payload.preview.plan.days[2].endCityId, target.id);
  stub.noBalance = true;
  const failed = await update(included, {
    note: '更正第二天的城市',
    patch: { title: '手填标题' },
  });
  assert.equal(failed.state, 'ready');
  assert.equal(failed.payload.fields.title, '手填标题');
  assert.match(
    failed.payload.preview.changes.join(''),
    /余额不足.*管理员.*补充说明.*手动/,
  );
  assert.deepEqual(failed.payload.fields.days, included.payload.fields.days);
  const chat = await h.call<Session>(
    a,
    'POST',
    base + '/sessions/' + sessionId + '/turns',
    { requestId: randomUUID(), question: '帮忙整理一下' },
    201,
  );
  assert.equal(chat.turns.at(-1)!.state, 'failed');
  assert.equal(chat.turns.at(-1)!.metrics.failure, 'insufficient_balance');
  const used = stub.inputs.length;
  const repaired = await update(failed, {
    patch: {
      days: [{ ...failed.payload.fields.days![0], overnight: origin.nameZh }],
    },
  });
  assert.equal(
    repaired.state,
    'ready',
    JSON.stringify(repaired.payload.preview.issues),
  );
  assert.equal(repaired.payload.fields.days![0].overnight, origin.nameZh);
  assert.equal(stub.inputs.length, used);
  stub.noBalance = false;
  await h.call(a, 'PUT', next, { version: repaired.version, action: 'cancel' });
  await h.db.query('UPDATE website_inquiries SET owner_id=$1 WHERE id=$2', [
    b.id,
    inquiry.id,
  ]);
  assert.deepEqual((await receipt()).results, []);
  assert.equal(
    (
      await h.call<{ total: number }>(
        a,
        'GET',
        base + '/sessions?keyword=' + saved.result.itineraryCode,
      )
    ).total,
    0,
  );
  // The original message stays usable even if no answer or extraction can be purchased.
  const blockedTurn = chat.turns.at(-1)!;
  stub.noBalance = true;
  const unsent = await h.call<Task>(
    a,
    'POST',
    base + '/forms',
    {
      requestId: randomUUID(),
      sessionId,
      messages: [{ turnId: blockedTurn.id, role: 'user' }],
    },
    201,
  );
  assert.equal(unsent.state, 'incomplete');
  assert.match(unsent.payload.preview.changes.join(''), /余额不足.*所选消息/);
  const gapPath = base + '/forms/' + unsent.id;
  const dates = ['2027-01-04', '2027-01-08'];
  const prepared = await h.call<Task>(a, 'PUT', gapPath, {
    action: 'correct',
    version: unsent.version,
    requestId: randomUUID(),
    patch: {
      customerName: '测试客户',
      country: 'Malaysia',
      startDate: dates[0],
      serviceDates: dates,
      plannedDays: 2,
      pax: 2,
      requirements: '仅两天导游，交通和住宿自理。',
      title: '两日英语导游',
      days: [
        { number: 1, depart: origin.nameZh, end: origin.nameZh },
        { number: 2, depart: target.nameZh, end: target.nameZh },
      ],
    },
  });
  assert.equal(
    prepared.state,
    'ready',
    JSON.stringify(prepared.payload.preview.issues),
  );
  const made = await h.call<Task>(
    a,
    'POST',
    gapPath + '/confirm',
    { version: prepared.version, confirm: true },
    201,
  );
  const gap = await h.call<WebsiteItinerary>(
    a,
    'GET',
    '/website/itineraries/' + made.result.itineraryId,
  );
  assert.deepEqual(gap.serviceDates, dates);
  checkCityDays(gap.days, 2);
  assert.deepEqual(
    gap.days.map((d) => d.departCityId),
    [origin.id, target.id],
  );
  assert.deepEqual((await receipt()).results, [
    {
      ...made.result,
      status: 'draft',
      duration: 2,
      startDate: dates[0],
      serviceDates: dates,
      hotelNights: 0,
    },
  ]);
  stub.noBalance = false;

  // Append to the saved inquiry using its calendar, never its private text.
  const existing = await h.call<WebsiteInquiry>(
    a,
    'GET',
    '/website/inquiries/' + made.result.inquiryId,
  );
  stub.output = {
    plannedDays: 5,
    requirements: '不修改原询盘',
    days: [
      { number: 2, city: target.nameZh },
      { number: 1, city: origin.nameZh },
    ],
  };
  const append = await h.call<Task>(
    a,
    'POST',
    base + '/forms',
    {
      requestId: randomUUID(),
      sessionId,
      inquiryId: existing.id,
      messages: [{ turnId: blockedTurn.id, role: 'user' }],
    },
    201,
  );
  const originalInput = dialogue(stub.inputs.at(-1)!)[0].data;
  assert.deepEqual(originalInput.inquiry, {
    plannedDays: 2,
    startDate: dates[0],
    serviceDates: dates,
  });
  assert(!stub.inputs.at(-1)?.includes(existing.requirements));
  assert(!stub.inputs.at(-1)?.includes(existing.customerName));
  assert.equal(append.state, 'incomplete');
  assert.equal(append.payload.preview.locations[0].field, 'inquiryCalendar');
  checkCityDays(append.payload.preview.plan.days, 2);
  const callsAtConflict = stub.inputs.length;
  const appendPath = base + '/forms/' + append.id;
  const checked = await h.call<Task>(a, 'PUT', appendPath, {
    action: 'correct',
    requestId: randomUUID(),
    version: append.version,
    patch: { plannedDays: 2, startDate: dates[0], serviceDates: dates },
  });
  assert.equal(
    checked.state,
    'ready',
    JSON.stringify(checked.payload.preview.issues),
  );
  assert.equal(stub.inputs.length, callsAtConflict);
  const accepted = await h.call<Task>(
    a,
    'POST',
    appendPath + '/confirm',
    { version: checked.version, confirm: true },
    201,
  );
  assert.equal(accepted.result.inquiryId, existing.id);
  assert.notEqual(accepted.result.itineraryId, gap.id);
  const nextPlan = await h.call<WebsiteItinerary>(
    a,
    'GET',
    '/website/itineraries/' + accepted.result.itineraryId,
  );
  checkCityDays(nextPlan.days, 2);
  assert.deepEqual(nextPlan.serviceDates, dates);
  assert.deepEqual(
    nextPlan.days.map((d) => d.endCityId),
    [origin.id, target.id],
  );
  const afterAppend = await h.call<WebsiteInquiry>(
    a,
    'GET',
    '/website/inquiries/' + existing.id,
  );
  assert.equal(afterAppend.requirements, existing.requirements);
  assert.deepEqual(afterAppend.serviceDates, dates);
  const originalPlan = await h.call<WebsiteItinerary>(
    a,
    'GET',
    '/website/itineraries/' + gap.id,
  );
  assert.deepEqual(originalPlan.days, gap.days);
}

async function checkIntakeSource(
  actor: Actor,
  stub: { output?: object; inputs: string[] },
) {
  const [mail] = await h.db.query<{ id: string; messageId: string }[]>(
    `WITH thread AS (
      INSERT INTO mail_threads(mailbox,subject,customer_email,last_at,has_inbound,owner_id)
      VALUES ('test@example.test','Trip','source@example.test',now(),true,$1) RETURNING id)
     INSERT INTO mail_messages(thread_id,direction,state,subject,sender,body,occurred_at)
      SELECT id,'inbound','received','Trip','{"name":"Test","email":"source@example.test"}','Website. 两天都在测试城。','2026-12-30T19:05Z' FROM thread
      RETURNING thread_id AS id, id AS "messageId"`,
    [actor.id],
  );
  const [wa, tracked] = await h.db.query<{ id: string; messageId: string }[]>(
    `WITH account AS (
       INSERT INTO whatsapp_accounts(space_id,waba_id,phone) VALUES('source-space','source-wa','1111111111') RETURNING id),
     contact AS (
       INSERT INTO whatsapp_contacts(account_id,name,bsuid) SELECT id,'Test',name FROM account CROSS JOIN (VALUES('test.A'),('test.B')) AS names(name) RETURNING id,account_id),
     conv AS (
       INSERT INTO whatsapp_conversations(account_id,contact_id,owner_id)
       SELECT account_id,id,$1 FROM contact RETURNING id,account_id)
     INSERT INTO whatsapp_messages(account_id,conversation_id,direction,source,kind,text,status,occurred_at)
       SELECT account_id,id,'inbound','customer','text','Friend referral','received','2026-12-30T19:05Z' FROM conv
       RETURNING conversation_id AS id,id AS "messageId"`,
    [actor.id],
  );
  await h.db.query(
    `INSERT INTO whatsapp_message_sources(message_id,source_reference,acquisition_source) VALUES ($1,'tracking-test','广告追踪')`,
    [tracked.messageId],
  );
  await h.db.query(
    `INSERT INTO whatsapp_messages(account_id,conversation_id,direction,source,kind,text,status,occurred_at)
      SELECT account_id,id,'inbound','customer','text','Another message','received',now() FROM whatsapp_conversations WHERE id=$1`,
    [wa.id],
  );
  for (const source of [
    { channel: 'mail', ...mail, version: 1 },
    { channel: 'whatsapp', id: wa.id, version: 1 },
    { channel: 'whatsapp', id: tracked.id, version: 1 },
  ]) {
    const session = await h.call<Session>(
      actor,
      'POST',
      base + '/sessions',
      { intake: true },
      201,
    );
    const email = source.channel === 'mail';
    const locked = source.id === tracked.id;
    const reported = email ? '网站' : '朋友推荐';
    const path = base + '/forms';
    stub.output = {
      type: 'json_object',
      country: '马来西亚',
      ...(email
        ? {
            days: [
              {
                number: 1,
                through: 2,
                city: '测试城',
                basis: '两天都在测试城',
              },
            ],
          }
        : { destinations: ['测试城'] }),
      plannedDays: 2,
      pax: 2,
      serviceDates: ['2027-06-04', email ? '2027-06-06' : '2027-06-05'],
      acquisitionSource: reported,
      requirements: email
        ? { 司机: '英语司机', 酒店: '酒店自订', 无障碍: '带折叠轮椅' }
        : '只想游览测试城；需要包车。两个服务日仍按原顺序，城市和住宿不变。',
    };
    const first = await h.call<Task>(
      actor,
      'POST',
      path,
      { sessionId: session.id, source, requestId: randomUUID() },
      201,
    );
    const url = path + '/' + first.id;
    assert.equal(
      first.state,
      'ready',
      JSON.stringify(first.payload.preview.issues),
    );
    const { preview, fields } = first.payload;
    assert.equal(preview.inquiry.receivedAt, '2026-12-31 03:05');
    assert.equal(
      preview.changes.some((msg) => msg.includes('目的地还没填')),
      email,
    );
    if (email) assert.equal(fields.destinations, undefined);
    assert.equal(fields.acquisitionSource, locked ? '广告追踪' : reported);
    assert.equal(
      fields.requirements,
      email ? '英语司机；酒店自订；带折叠轮椅' : '需要包车。',
    );
    assert(!('preferenceParts' in first.payload));
    assert.equal(
      preview.plan.title,
      email ? '测试城 2 个服务日' : '测试城 2 日游',
    );
    assert(!preview.changes.some((msg) => msg.includes('对应的填写位置')));
    stub.output = { type: 'json_object', acquisitionSource: '老客推荐' };
    const updated = await h.call<Task>(actor, 'PUT', url, {
      action: 'correct',
      version: first.version,
      requestId: randomUUID(),
      note: '改成老客推荐',
    });
    assert.equal(
      updated.payload.fields.acquisitionSource,
      locked ? '广告追踪' : '老客推荐',
    );
    await h.call(
      actor,
      'PUT',
      url,
      {
        action: 'correct',
        version: updated.version,
        requestId: randomUUID(),
        patch: { receivedAt: '2026-12-30 00:00' },
      },
      400,
      'VALIDATION_ERROR',
    );
    let revision = updated;
    if (email) {
      stub.output = { requirements: { 用车: '中文司机' } };
      revision = await h.call<Task>(actor, 'PUT', url, {
        action: 'correct',
        version: updated.version,
        requestId: randomUUID(),
        note: '改中文司机',
      });
      assert.equal(
        revision.payload.fields.requirements,
        '中文司机；酒店自订；带折叠轮椅',
      );
      assert(!('preferenceParts' in revision.payload));
      const request = JSON.parse(stub.inputs.at(-1)!) as {
        messages: { content: string }[];
      };
      const body = JSON.parse(request.messages.at(-1)!.content) as {
        已填资料: { requirements: unknown };
      };
      assert.deepEqual(body.已填资料.requirements, {
        司机: '英语司机',
        酒店: '酒店自订',
        无障碍: '带折叠轮椅',
      });
    }
    const corrected = await h.call<Task>(actor, 'PUT', url, {
      action: 'correct',
      version: revision.version,
      requestId: randomUUID(),
      patch: {
        ...(email && { requirements: '改为只租车', destinations: ['测试城'] }),
        acquisitionSource: reported,
        contactChannel: 'WeChat',
        ...(locked && { title: '自定名称' }),
      },
    });
    if (email) {
      assert(
        !corrected.payload.preview.changes.some((msg) =>
          msg.includes('目的地还没填'),
        ),
      );
      const [row] = await h.db.query<{ grouped: boolean }[]>(
        "SELECT payload ? 'preferenceParts' AS grouped FROM website_ai_forms WHERE id=$1",
        [first.id],
      );
      assert.equal(row.grouped, false);
    }
    const saved = await h.call<Task>(
      actor,
      'POST',
      url + '/confirm',
      { version: corrected.version, confirm: true },
      201,
    );
    const inquiry = await h.call<WebsiteInquiry>(
      actor,
      'GET',
      '/website/inquiries/' + saved.result.inquiryId,
    );
    assert.equal(inquiry.ownerId, actor.id);
    assert.equal(inquiry.acquisitionSource, locked ? '广告追踪' : reported);
    assert.equal(inquiry.contactChannel, email ? 'Email' : 'WhatsApp');
    assert.equal(inquiry.receivedAt, preview.inquiry.receivedAt);
    const [snapshot] = await h.db.query<{ receivedAt: string }[]>(
      `SELECT saved #>> '{inquiry,receivedAt}' AS "receivedAt" FROM website_ai_intake_records WHERE form_id=$1 AND saved IS NOT NULL`,
      [first.id],
    );
    assert.equal(snapshot.receivedAt, inquiry.receivedAt);
    assert.equal(inquiry.internalRemark, email ? '改为只租车' : '需要包车。');
    if (locked) assert.equal(corrected.payload.preview.plan.title, '自定名称');
  }
}

async function main() {
  try {
    await h.start({
      from: 1796256063000,
      seed: async () => {
        await h.db.query(
          "INSERT INTO system_business_dictionary_items(type_id,code,name,english_name) SELECT id,'MYS','马来西亚','Malaysia' FROM system_business_dictionary_types WHERE code='country-region'",
        );
        await h.db.query(
          "INSERT INTO trip_card_ai_usage_daily(day,input_tokens,output_tokens,total_tokens,cost) VALUES('2020-01-01',100,100,200,0.01)",
        );
      },
    });
    assert.deepEqual(await h.db.runMigrations(), []);
    const a = await h.actor('website'),
      b = await h.actor('website'),
      manager = await h.actor('website', 'BUSINESS_MANAGER'),
      admin = await h.actor('headquarters', 'ROOT', null, undefined, 'mango'),
      other = await h.actor('linxi');
    for (const name of ['travelops_prod', 'local', '']) {
      const disabled = new IntakeRecords(
        new ConfigService({ DATABASE_NAME: name }),
      );
      assert.equal(disabled.begin('entry'), undefined);
      assert.throws(() =>
        disabled.read(h.db.manager, randomUUID(), randomUUID(), 1),
      );
    }
    const settings = h.get(ReviewSettings);
    await h.db.query('UPDATE website_ai_settings SET encrypted_key=$1', [
      settings.seal('local-simulation'),
    ]);
    const saved = await h.call<{ maskedKey: string }>(
      admin,
      'PUT',
      base + '/settings',
      {
        key: 'sk-synthetic.workspace.mock',
        version: 1,
        assistant: true,
        imports: true,
        vectors: false,
        workspace: '',
        region: 'cn-beijing',
        model: 'qwen3.7-text-embedding',
        dimensions: 1024,
      },
    );
    assert.equal(saved.maskedKey, '••••mock');
    assert(!JSON.stringify(saved).includes('synthetic.workspace'));
    await h.call(manager, 'PUT', base + '/settings', {}, 403, 'AUTH_FORBIDDEN');
    await h.call(
      other,
      'GET',
      base + '/sessions',
      undefined,
      403,
      'AUTH_FORBIDDEN',
    );
    const cfg = await h.get(WebsiteService).config(h.db.manager, 'website');
    const city = {
      id: randomUUID(),
      nameZh: '测试城',
      nameEn: 'Test City',
      status: 'enabled',
      resourceId: null,
    };
    await h.db.query(
      "UPDATE website_config_versions SET config=jsonb_set(config,'{cities}',$1) WHERE version=$2",
      [JSON.stringify([...cfg.cities, city]), cfg.version],
    );
    let calls = 0;
    const formStub: {
      inputs: string[];
      output?: object;
      raw?: string;
      noBalance?: boolean;
    } = { inputs: [] };
    let duringModel: (() => Promise<void>) | undefined;
    function whileWaiting(check: () => Promise<void>) {
      duringModel = async () => {
        duringModel = undefined;
        await check();
      };
    }
    let general: 'identity' | 'chat' | undefined;
    let sawModel = false;
    globalThis.fetch = async (url, init) => {
      assert(typeof url === 'string');
      if (url.startsWith(h.url)) return real(url, init);
      assert.equal(url, 'https://api.deepseek.com/chat/completions');
      const step = callContext.getStore()?.step;
      assert(typeof init?.body === 'string');
      if (step === 'form') formStub.inputs.push(init.body);
      if (formStub.noBalance) return new Response('mock', { status: 402 });
      assert(!init.body.includes('13800138000'));
      if (step === 'answer') assert(!init.body.includes(resultId));
      if (general && step === 'answer')
        sawModel = init.body.includes('deepseek-flash');
      calls++;
      await duringModel?.();
      const answer =
        step === 'route'
          ? general
            ? { scope: general }
            : { scope: 'knowledge', terms: ['避峰'] }
          : step === 'form'
            ? (formStub.output ?? {
                country: '马来西亚',
                plannedDays: 1,
                requirements: '测试城一日游',
                days: [{ number: 1, city: '测试城' }],
              })
            : step === 'extract'
              ? {
                  rows: [
                    {
                      i: 0,
                      items: [
                        {
                          kind: 'whole',
                          title: '避峰',
                          category: '行程',
                        },
                      ],
                    },
                    { i: 1, items: [] },
                    {
                      i: 2,
                      items: [
                        {
                          kind: 'conflict',
                          title: '同日单程票价',
                          claims: ['单程15元', '单程30元'],
                          values: ['15', '30'],
                        },
                      ],
                    },
                    {
                      i: 3,
                      items: [
                        {
                          kind: 'conflict',
                          title: '票价',
                          claims: ['单程15元', '单程30元'],
                          values: ['15', '30'],
                        },
                      ],
                    },
                  ],
                }
              : general
                ? { answer: '普通交流' }
                : { answer: '测试完成', citations: [0] };
      return Promise.resolve(
        Response.json({
          usage: {
            total_tokens: 100,
            prompt_tokens: 75,
            completion_tokens: 25,
            prompt_cache_hit_tokens: 10,
          },
          choices: [
            {
              finish_reason: 'stop',
              message: { content: formStub.raw ?? JSON.stringify(answer) },
            },
          ],
        }),
      );
    };
    const file = new FormData();
    file.append(
      'file',
      new Blob([
        '避峰请早点出发，测试点和另一测试点是公交站。\n接车点在哪里？\n同日票价，甲称单程15元，乙称单程30元。\n单程15元，返程未核。\n缺少模型输出',
      ]),
      'test.txt',
    );
    const upload = await h.call(manager, 'POST', base + '/files', file, 201);
    assert.equal(
      (await h.call(manager, 'POST', base + '/files', file, 201)).id,
      upload.id,
    );
    const path = base + '/files/' + upload.id;
    const parts = async () =>
      h.call<{
        list: {
          id: string;
          state: string;
          warning: string;
          candidates: {
            id: string;
            version: number;
            kind: string;
            content: { body: string };
          }[];
        }[];
      }>(manager, 'GET', path + '/parts');
    const selected = (await parts()).list.map((p) => p.id);
    const part = selected[0];
    whileWaiting(async () => {
      await h.db.query(
        'SELECT id FROM website_kb_parts WHERE id=$1 FOR UPDATE NOWAIT',
        [part],
      );
      const duplicate = await h.call<{ results: { state: string }[] }>(
        manager,
        'POST',
        path + '/extract',
        { parts: selected },
        201,
      );
      assert(duplicate.results.every((item) => item.state === 'skipped'));
    });
    const extracted = await h.call<{ results: { state: string }[] }>(
      manager,
      'POST',
      path + '/extract',
      { parts: selected },
      201,
    );
    const after = (await parts()).list;
    const states = ['done', 'skipped', 'done', 'skipped', 'failed'];
    assert.deepEqual(
      extracted.results.map((r) => r.state),
      states,
    );
    assert.deepEqual(
      after.map((r) => r.state),
      states,
    );
    assert.deepEqual(
      after.map((r) => r.candidates.map((c) => c.kind)),
      [['knowledge'], [], ['question'], [], []],
    );
    assert.equal(
      after[0].candidates[0].content.body,
      '避峰请早点出发，测试点和另一测试点是公交站。',
    );
    assert.match(after[1].warning, /没有可提取/);
    assert.equal(after[2].candidates[0].content.body, '单程15元\n单程30元');
    await h.call(
      manager,
      'POST',
      path + '/extract',
      { parts: selected.slice(0, 4) },
      201,
    );
    assert.equal(calls, 1);
    // Resource routing remains available through manual review.
    await h.call(
      manager,
      'POST',
      path + '/decisions',
      {
        action: 'replace',
        items: [{ id: after[0].candidates[0].id, version: 1 }],
        values: [
          { kind: 'knowledge', title: '避峰', body: '早点出发' },
          {
            kind: 'resource',
            title: '测试地点',
            body: '公交站点',
            target: '测试点',
          },
          {
            kind: 'resource',
            title: '站点补充',
            body: '另一地点',
            target: '另一测试点',
          },
        ],
      },
      201,
    );
    const candidates = (await parts()).list[0].candidates;
    const candidate = candidates.find((c) => c.kind === 'knowledge')!;
    const items = candidates
      .filter((c) => c.kind === 'resource')
      .map((c, i) => ({
        id: c.id,
        version: 1,
        change: {
          group: 'places',
          action: 'create',
          record: {
            id: randomUUID(),
            cityId: city.id,
            type: 'station',
            status: 'disabled',
            nameZh: '测试点' + i,
            nameEn: 'Test place ' + i,
            evidence: { pending: true },
          },
        },
      }));
    await h.call(
      manager,
      'POST',
      path + '/resources',
      { configVersion: cfg.version, items },
      403,
      'AUTH_FORBIDDEN',
    );
    await h.call(
      admin,
      'POST',
      path + '/resources',
      { configVersion: cfg.version + 1, items },
      409,
      'CONFLICT',
    );
    const before = await h.db.query<unknown[]>(
      'SELECT version FROM website_config_versions',
    );
    await h.call(
      admin,
      'POST',
      path + '/resources',
      { configVersion: cfg.version, items },
      201,
    );
    assert.equal(
      (
        await h.db.query<unknown[]>(
          'SELECT version FROM website_config_versions',
        )
      ).length,
      before.length + 1,
    );
    const extra = randomUUID();
    await h.db.query(
      "INSERT INTO website_kb_candidates(id,part_id,kind,content,config_version) VALUES ($1,$2,'resource','{}',$3)",
      [extra, part, cfg.version],
    );
    const currentCfg = await h
      .get(WebsiteService)
      .snapshot(h.db.manager, 'website');
    const currentPlace = currentCfg.catalog.places.find(
      (r) => r.id === items[0].change.record.id,
    )!;
    const update = {
      configVersion: currentCfg.config.version,
      items: [
        {
          id: extra,
          version: 1,
          change: { group: 'places', action: 'update', record: currentPlace },
        },
      ],
    };
    await h.call(
      admin,
      'POST',
      path + '/resources',
      update,
      400,
      'VALIDATION_ERROR',
    );
    currentPlace.nameEn = 'Changed Station';
    await h.call(admin, 'POST', path + '/resources', update, 201);
    assert.equal(
      (
        await h.get(WebsiteService).snapshot(h.db.manager, 'website')
      ).catalog.places.find((r) => r.id === currentPlace.id)?.nameEn,
      'Changed Station',
    );
    const { resultId } = await h.call<{ resultId: string }>(
      manager,
      'POST',
      path + '/decisions',
      {
        action: 'draft',
        items: [{ id: candidate.id, version: 1 }],
        content: {
          title: '避峰',
          category: '经验',
          body: '早点出发',
          source: '模拟',
          checkedOn: '2025-01-01',
        },
      },
      201,
    );
    const entry = base + '/entries/' + resultId;
    await h.call(manager, 'POST', entry + '/submit', { version: 1 }, 201);
    await h.call(
      a,
      'POST',
      entry + '/publish',
      { version: 2 },
      403,
      'AUTH_FORBIDDEN',
    );
    type Checked = { checkedOn?: string };
    const approved = await h.call<{ draft: Checked }>(
      manager,
      'POST',
      entry + '/approve',
      { version: 2 },
      201,
    );
    const reviewDay = approved.draft.checkedOn;
    assert.ok(reviewDay);
    assert.notEqual(reviewDay, '2025-01-01');
    const pending = await h.call<{ list: { id: string; content: Checked }[] }>(
      manager,
      'GET',
      base + '/entries?view=review&state=approved',
    );
    assert.equal(
      pending.list.find((row) => row.id === resultId)?.content.checkedOn,
      reviewDay,
    );
    await h.call(manager, 'POST', entry + '/publish', { version: 3 }, 201);
    general = 'identity';
    const conversation = await h.call(a, 'POST', base + '/sessions', {}, 201);
    const ordinary = await h.call<Session>(
      a,
      'POST',
      base + '/sessions/' + conversation.id + '/turns',
      { question: '你是什么模型', requestId: randomUUID() },
      201,
    );
    assert.equal(ordinary.turns[0].state, 'done');
    assert.match(ordinary.turns[0].answer, /deepseek-flash/);
    assert.equal(calls, 2);
    general = 'chat';
    const dialog = await h.call<Session>(
      a,
      'POST',
      base + '/sessions/' + conversation.id + '/turns',
      { question: '帮我写一句问候', requestId: randomUUID() },
      201,
    );
    assert.equal(dialog.turns[1].state, 'done');
    assert.equal(dialog.turns[1].answer, '普通交流');
    assert.deepEqual(dialog.turns[1].metrics, { citations: 0 });
    assert(sawModel);
    assert.deepEqual(ordinary.turns[0].sources, []);
    assert.deepEqual(ordinary.turns[0].metrics, { citations: 0 });
    assert.equal(calls, 4); // Extraction, model identity, then routing and a conversational answer.
    general = undefined;
    const s = await h.call(a, 'POST', base + '/sessions', {}, 201),
      session = base + '/sessions/' + s.id;
    await h.call(b, 'GET', session, undefined, 404, 'NOT_FOUND');
    const q = {
      question:
        '帮我建单，客户称呼：测试客人，电话 13800138000。测试城一日游，怎么避峰？',
      requestId: randomUUID(),
    };
    const answer = await h.call<Session>(a, 'POST', session + '/turns', q, 201);
    assert.match(answer.turns[0].answer, /测试完成/);
    const query = base + '/sessions?keyword=' + encodeURIComponent('避峰');
    const matches = await h.call<{
      list: { id: string; searchSnippet: string }[];
    }>(a, 'GET', query);
    assert.match(
      matches.list.find((row) => row.id === s.id)!.searchSnippet,
      /避峰/,
    );
    assert.doesNotMatch(JSON.stringify(matches), /13800138000|测试客人/);
    assert.equal((await h.call<{ total: number }>(b, 'GET', query)).total, 0);
    const live = await h.call<{ list: { id: string; content: Checked }[] }>(
      a,
      'GET',
      base + '/entries?view=live',
    );
    assert.equal(
      live.list.find((row) => row.id === resultId)?.content.checkedOn,
      reviewDay,
    );
    const boss = await h.actor(
      'headquarters',
      'BOSS',
      null,
      undefined,
      'murphy',
    );
    await h.call(boss, 'GET', base + '/sessions');
    await h.call(boss, 'GET', session, undefined, 404, 'NOT_FOUND');
    const bossLive = await h.call<typeof live>(
      boss,
      'GET',
      base + '/entries?view=live',
    );
    assert.deepEqual(bossLive.list, live.list);
    for (const view of ['review', 'mine'])
      await h.call(
        boss,
        'GET',
        base + '/entries?view=' + view,
        undefined,
        403,
        'AUTH_FORBIDDEN',
      );
    await h.call(boss, 'POST', base + '/entries', {}, 403, 'AUTH_FORBIDDEN');
    await h.call(manager, 'GET', base + '/entries?view=review');
    const history = await h.call<
      { action: string; created_at: string; content: Checked }[]
    >(manager, 'GET', entry + '/history');
    const approval = history.find((row) => row.action === 'approve')!;
    assert.equal(
      reviewDay,
      new Date(approval.created_at).toLocaleDateString('sv-SE', {
        timeZone: 'Asia/Shanghai',
      }),
    );
    assert.deepEqual(
      history.map((row) => [row.action, row.content.checkedOn]),
      [
        ['publish', reviewDay],
        ['approve', reviewDay],
        ['submit', '2025-01-01'],
        ['create', '2025-01-01'],
      ],
    );
    await h.call(a, 'PUT', session + '/turns/' + q.requestId + '/feedback', {
      feedback: 'helpful',
    });
    assert.equal(
      (await h.call<Session>(a, 'POST', session + '/turns', q, 201)).rounds,
      1,
    );
    assert.equal(calls, 6);
    assert.equal(
      (await h.db.query<unknown[]>('SELECT id FROM website_inquiries')).length,
      0,
    );
    const startBody = {
      sessionId: s.id,
      requestId: randomUUID(),
      messages: [
        { turnId: q.requestId, role: 'assistant' },
        { turnId: q.requestId, role: 'user' },
      ],
    };
    const formsPath = base + '/forms';
    whileWaiting(async () => {
      await h.db.query(
        'SELECT id FROM website_ai_sessions WHERE id=$1 FOR UPDATE NOWAIT',
        [s.id],
      );
      const running = await h.call<Task>(
        a,
        'GET',
        formsPath + '/' + startBody.requestId,
      );
      assert.equal(running.state, 'processing');
      assert.equal(running.payload, null);
      for (const requestId of [startBody.requestId, randomUUID()]) {
        const duplicate = await h.call<Task>(
          a,
          'POST',
          formsPath,
          {
            ...startBody,
            requestId,
            messages: [...startBody.messages].reverse(),
          },
          201,
        );
        assert.equal(duplicate.id, running.id);
        assert.equal(duplicate.state, 'processing');
      }
    });
    const task = await h.call<Task>(a, 'POST', formsPath, startBody, 201);
    assert.equal(
      (await h.call<Task>(a, 'POST', formsPath, startBody, 201)).id,
      task.id,
    );
    assert.equal(calls, 7);
    assert.equal(
      task.state,
      'ready',
      JSON.stringify(task.payload.preview.issues),
    );
    const confirm = base + '/forms/' + task.id + '/confirm';
    const [x, y] = await Promise.all(
      [1, 2].map(() =>
        h.call<Task>(a, 'POST', confirm, { version: 1, confirm: true }, 201),
      ),
    );
    assert.equal(x.result.itineraryId, y.result.itineraryId);
    await h.call(a, 'GET', '/website/inquiries/' + x.result.inquiryId);
    await h.call(a, 'GET', '/website/itineraries/' + x.result.itineraryId);
    const append = await h.call<Task>(
      a,
      'POST',
      base + '/forms',
      {
        sessionId: s.id,
        requestId: randomUUID(),
        messages: [{ turnId: q.requestId, role: 'assistant' }],
        inquiryId: x.result.inquiryId,
      },
      201,
    );
    const next = await h.call(
      a,
      'POST',
      base + '/sessions',
      { continued: s.id },
      201,
    );
    await h.call(a, 'PUT', base + '/forms/' + append.id, {
      action: 'move',
      sessionId: next.id,
      version: 1,
    });
    await h.call(
      a,
      'POST',
      base + '/forms/' + append.id + '/confirm',
      { version: 1, confirm: true },
      409,
      'CONFLICT',
    );
    await h.call(
      a,
      'POST',
      base + '/forms/' + append.id + '/confirm',
      { version: 2, confirm: true },
      201,
    );
    assert.equal(
      (await h.db.query<unknown[]>('SELECT id FROM website_inquiries')).length,
      1,
    );
    assert.equal(
      (await h.db.query<unknown[]>('SELECT id FROM website_itineraries'))
        .length,
      2,
    );
    await h.call(manager, 'DELETE', path, { confirm: true });
    assert.match(
      (await h.call<Session>(a, 'GET', session)).turns[0].answer,
      /失效/,
    );
    for (const view of [
      'features',
      'turns',
      'sessions',
      'calls',
      'people',
      'models',
      'day',
      'month',
      'quality',
    ]) {
      const usage = await h.call<{ summary: { tokens: number } }>(
        manager,
        'GET',
        base + '/usage?view=' + view,
      );
      assert.equal(usage.summary.tokens, calls * 100 + 200);
      assert(!JSON.stringify(usage).includes('测试客人'));
    }
    // Lifetime figures span the whole session, even on a filtered page.
    const primary = await h.call(a, 'POST', base + '/sessions', {}, 201);
    const otherSession = await h.call(a, 'POST', base + '/sessions', {}, 201);
    const noUsage = await h.call(a, 'POST', base + '/sessions', {}, 201);
    for (const [sessionId, model, tokens, cost] of [
      [primary.id, 'page-test', 30, 0.2],
      [primary.id, 'other-test', 70, 0.7],
      [otherSession.id, 'page-test', 10, 0.1],
    ] as const) {
      await h.db.query(
        `INSERT INTO website_ai_calls
        (id,started_at,session_id,feature,step,model,outcome,retry,elapsed_ms,usage)
        VALUES ($1,now(),$2,'assistant','answer',$3,'success',0,10,$4)`,
        [
          randomUUID(),
          sessionId,
          model,
          { total: tokens, estimatedCost: cost },
        ],
      );
    }
    await h.db.query(
      `INSERT INTO website_ai_turns
      (id,session_id,seq,kind,question,refs,state)
      VALUES ($1,$2,1,'chat','test',$3,'done'),($4,$2,2,'chat','test',$5,'done')`,
      [
        randomUUID(),
        primary.id,
        [otherSession.id, noUsage.id],
        randomUUID(),
        [otherSession.id],
      ],
    );
    const page = (filter: string) =>
      h.call<{
        total: number;
        summary: { tokens: number };
        list: {
          key: string;
          tokens: number;
          cost: string;
          lifetimeCost: string | null;
          lifetimeTokens: number | null;
          refs: string[] | null;
        }[];
      }>(
        manager,
        'GET',
        base + '/usage?view=sessions&pageSize=1&sort=cost&' + filter,
      );
    const filter = 'feature=assistant&model=page-test&page=';
    const first = await page(filter + '1');
    assert.equal(first.total, 2);
    assert.equal(first.summary.tokens, 40);
    const row = first.list[0];
    assert.equal(row.key, primary.id);
    assert.equal(row.tokens, 30);
    assert.equal(row.cost, '0.2');
    assert.equal(row.lifetimeTokens, 100);
    assert.equal(row.lifetimeCost, '0.9');
    assert.deepEqual(row.refs, [otherSession.id, noUsage.id].sort());
    const second = await page(filter + '2');
    assert.equal(second.list[0].key, otherSession.id);
    assert.equal(second.list[0].lifetimeTokens, 10);
    assert.equal(second.list[0].refs, null);
    const beyond = await page(filter + '3');
    assert.deepEqual(beyond.list, []);
    assert.equal(beyond.total, 2);
    assert.equal(beyond.summary.tokens, 40);
    const empty = await page('sessionId=' + noUsage.id);
    assert.equal(empty.total, 0);
    assert.deepEqual(empty.list, []);
    await h.db.query('UPDATE website_ai_sessions SET rounds=99 WHERE id=$1', [
      s.id,
    ]);
    const req = () =>
      h.call(
        a,
        'POST',
        session + '/turns',
        { ...q, requestId: randomUUID() },
        201,
      );
    const sent = await Promise.allSettled([req(), req()]);
    assert.equal(sent.filter((r) => r.status === 'fulfilled').length, 1);
    const done = await h.call<Session>(a, 'GET', session);
    assert.equal(done.rounds, 100);
    await h.call(a, 'DELETE', session, {
      confirm: true,
      version: done.version,
      references: [next.id],
    });
    await h.call(a, 'GET', session, undefined, 404, 'NOT_FOUND');
    const blank = await h.call(
      a,
      'POST',
      base + '/entries',
      {
        title: '未填核实日',
        category: '经验',
        body: '测试',
        source: '模拟',
      },
      201,
    );
    const blankPath = base + '/entries/' + blank.id;
    await h.call(a, 'POST', blankPath + '/submit', { version: 1 }, 201);
    const reviewed = await h.call<{ draft: Checked }>(
      manager,
      'POST',
      blankPath + '/approve',
      { version: 2 },
      201,
    );
    assert.match(reviewed.draft.checkedOn ?? '', /^\d{4}-\d{2}-\d{2}$/);
    await h.call(manager, 'POST', blankPath + '/publish', { version: 3 }, 201);
    await checkUsage(manager, a, b);
    await checkBatches(a, manager, b);
    await checkHistory(a);
    const models = h.get(Models);
    const config = { ...(await models.current()), workspace: 'ws-test' };
    const published = await h.db.query<{ id: string; version: number }[]>(
      'SELECT id,published AS version FROM website_kb_entries WHERE published IS NOT NULL LIMIT 2',
    );
    assert.equal(published.length, 2);
    const previousFetch = globalThis.fetch;
    let vectorCalls = 0;
    try {
      globalThis.fetch = (_url, init) => {
        vectorCalls++;
        assert(typeof init?.body === 'string');
        const payload = JSON.parse(init.body) as { input: string[] };
        assert.deepEqual(payload.input, ['first', 'second']);
        return Promise.resolve(
          Response.json({
            data: [1, 0].map((index) => ({
              index,
              embedding: Array<number>(config.dimensions).fill(index + 1),
            })),
            usage: { total_tokens: 2 },
          }),
        );
      };
      await models.indexBatch(
        config,
        published.map((row, i) => ({ ...row, body: i ? 'second' : 'first' })),
      );
      assert.equal(vectorCalls, 1);
      const vectors = await h.db.query<{ id: string; n: number }[]>(
        'SELECT entry_id AS id,embedding[1] AS n FROM website_kb_vectors WHERE entry_id=ANY($1::uuid[])',
        [published.map((row) => row.id)],
      );
      assert.deepEqual(
        published.map((row) => vectors.find((v) => v.id === row.id)?.n),
        [1, 2],
      );
    } finally {
      globalThis.fetch = previousFetch;
    }
    general = 'chat';
    const [mail] = await h.db.query<{ id: string; messageId: string }[]>(
      `WITH thread AS (
         INSERT INTO mail_threads(mailbox,subject,customer_email,last_at,has_inbound,owner_id)
         VALUES ('inbox@example.test','Test','client@example.test',now(),true,$1) RETURNING id)
       INSERT INTO mail_messages(thread_id,direction,state,subject,sender)
       SELECT id,'inbound','received','Test','{"email":"client@example.test"}' FROM thread
       RETURNING thread_id AS id, id AS "messageId"`,
      [b.id],
    );
    const [whatsapp] = await h.db.query<{ id: string }[]>(
      `WITH account AS (
         INSERT INTO whatsapp_accounts(space_id,waba_id,phone) VALUES('test-space','test-waba','0000000000') RETURNING id),
       contact AS (
         INSERT INTO whatsapp_contacts(account_id,name,bsuid) SELECT id,'Test','ZZ.test' FROM account RETURNING id,account_id)
       INSERT INTO whatsapp_conversations(account_id,contact_id,owner_id)
       SELECT account_id,id,$1 FROM contact RETURNING id`,
      [b.id],
    );
    // An intake can only read one currently assigned conversation. Use real local records.
    await h.db.query(
      "UPDATE mail_threads SET customer_name='Leslie',pax=3,internal_remark='hidden-planner-note' WHERE id=$1",
      [mail.id],
    );
    await h.db.query(
      "UPDATE mail_messages SET body='raw quote',authored_body='First mail to Kunming' WHERE id=$1",
      [mail.messageId],
    );
    await h.db.query(
      `INSERT INTO whatsapp_messages(account_id,conversation_id,direction,source,kind,text,status,occurred_at)
         SELECT account_id,id,'inbound','customer','text','First chat to Kunming','received',now()-interval '2 minutes' FROM whatsapp_conversations WHERE id=$1`,
      [whatsapp.id],
    );
    await h.db.query(
      `INSERT INTO whatsapp_messages(account_id,conversation_id,direction,source,kind,text,status,occurred_at)
         SELECT account_id,id,'inbound','customer','text','Three days','received',now() FROM whatsapp_conversations WHERE id=$1`,
      [whatsapp.id],
    );
    const sourceSession = await h.call<Session>(
      b,
      'POST',
      base + '/sessions',
      { intake: true },
      201,
    );
    const managerInboxSession = await h.call<Session>(
      manager,
      'POST',
      base + '/sessions',
      { intake: true },
      201,
    );
    for (const source of [
      { ...mail, channel: 'mail', version: 1 },
      { ...whatsapp, channel: 'whatsapp', version: 1 },
    ]) {
      const wrong = {
        sessionId: managerInboxSession.id,
        source,
        requestId: randomUUID(),
      };
      await h.call(manager, 'POST', formsPath, wrong, 403, 'AUTH_FORBIDDEN');
      const startInput = {
        sessionId: sourceSession.id,
        source,
        requestId: randomUUID(),
      };
      await h.call(
        b,
        'POST',
        formsPath,
        { ...startInput, source: { ...source, version: 100 } },
        409,
        'CONFLICT',
      );
      formStub.output = {
        country: '马来西亚',
        plannedDays: 3,
        pax: 2,
        requirements: '昆明包车',
      };
      const pending = await h.call<Task>(b, 'POST', formsPath, startInput, 201);
      const sent = formStub.inputs.at(-1)!;
      assert(
        !sent.includes('hidden-planner-note') &&
          !sent.includes('client@example.test'),
      );
      if (source.channel === 'mail') {
        assert(
          sent.includes('First mail to Kunming') && !sent.includes('raw quote'),
        );
        assert.equal(pending.payload.fields.contactInfo, 'client@example.test');
        assert.equal(pending.payload.fields.contactChannel, 'Email');
        assert.equal(pending.payload.fields.pax, 3);
      } else {
        assert(
          sent.includes('First chat to Kunming') &&
            sent.includes('Three days') &&
            !sent.includes('First mail to Kunming'),
        );
        assert.equal(pending.payload.fields.contactChannel, 'WhatsApp');
        assert.equal(pending.payload.fields.pax, 2);
      }
      if (source.channel === 'mail') {
        await h.db.query(
          'UPDATE mail_threads SET version=version+1 WHERE id=$1',
          [mail.id],
        );
        const obsolete = await h.call<Task>(
          b,
          'GET',
          formsPath + '/' + pending.id,
        );
        assert.equal(obsolete.state, 'invalidated');
        assert.equal(obsolete.payload, null);
        await h.call(
          b,
          'GET',
          recordPath(sourceSession.id, pending.id),
          undefined,
          404,
          'NOT_FOUND',
        );
        await h.call(
          b,
          'POST',
          formsPath + '/' + pending.id + '/confirm',
          { version: pending.version, confirm: true },
          409,
          'CONFLICT',
        );
        await h.db.query('UPDATE mail_threads SET version=1 WHERE id=$1', [
          mail.id,
        ]);
      } else {
        assert.equal(
          pending.payload.fields.originalMessage,
          'First chat to Kunming\n\nThree days',
        );
      }
      await h.call(b, 'PUT', formsPath + '/' + pending.id, {
        action: 'cancel',
        version: pending.version,
      });
    }
    await checkIntakeSource(b, formStub);
    formStub.output = undefined;
    for (const actor of [a, manager, admin, boss]) {
      const sessionId = (
        await h.call(actor, 'POST', base + '/sessions', {}, 201)
      ).id;
      const message = randomUUID();
      await h.call(
        actor,
        'POST',
        base + '/sessions/' + sessionId + '/turns',
        { ...q, requestId: message },
        201,
      );
      const start = () => ({
        sessionId,
        messages: [{ turnId: message, role: 'user' }],
        requestId: randomUUID(),
      });
      const forms = base + '/forms';
      if (actor === a) {
        await h.call(
          actor,
          'POST',
          forms,
          { ...start(), ownerId: b.id },
          403,
          'AUTH_FORBIDDEN',
        );
        const cancel = start();
        const path = forms + '/' + cancel.requestId;
        whileWaiting(async () => {
          const stopped = await h.call<Task>(actor, 'PUT', path, {
            version: 1,
            action: 'cancel',
          });
          assert.equal(stopped.state, 'cancelled');
        });
        const late = await h.call<Task>(actor, 'POST', forms, cancel, 201);
        assert.equal(late.state, 'cancelled');
        assert.equal(late.payload, null);
        const abandoned = await h.call<RecordDetail>(
          actor,
          'GET',
          recordPath(sessionId, cancel.requestId),
        );
        assert.equal(abandoned.stage, 'stopped');
        assert.equal(abandoned.rawReply, undefined);
        assert.equal(abandoned.fields, undefined);
        assert.deepEqual(
          await h.db.query('SELECT state FROM website_ai_turns WHERE id=$1', [
            cancel.requestId,
          ]),
          [{ state: 'stopped' }],
        );
        const draft = await h.call<Task>(actor, 'POST', forms, start(), 201);
        const correction = {
          requestId: randomUUID(),
          version: draft.version,
          action: 'correct',
          note: '改为2人',
        };
        const edit = forms + '/' + draft.id;
        whileWaiting(async () => {
          await h.db.query(
            'SELECT id FROM website_ai_forms WHERE id=$1 FOR UPDATE NOWAIT',
            [draft.id],
          );
          assert.equal(
            (await h.call<Task>(actor, 'PUT', edit, correction)).state,
            'processing',
          );
        });
        const count: number = calls;
        const corrected = await h.call<Task>(actor, 'PUT', edit, correction);
        assert.equal(calls, count + 1);
        assert.equal(corrected.version, draft.version + 1);
        assert.equal(corrected.state, 'ready');
        // Archiving the session while a correction is in flight must not erase the last preview.
        whileWaiting(async () => {
          const sessionPath = base + '/sessions/' + sessionId;
          const row = await h.call<Session>(actor, 'GET', sessionPath);
          await h.call(actor, 'PUT', sessionPath, {
            version: row.version,
            archived: true,
          });
        });
        await h.call(
          actor,
          'PUT',
          edit,
          {
            ...correction,
            requestId: randomUUID(),
            version: corrected.version,
          },
          409,
          'CONFLICT',
        );
        const recovered = await h.call<Task>(actor, 'GET', edit);
        assert.equal(recovered.state, corrected.state);
        assert.deepEqual(recovered.payload, corrected.payload);
        assert(recovered.version > corrected.version);
        continue;
      }
      await h.call(actor, 'POST', forms, start(), 400, 'VALIDATION_ERROR');
      await h.call(
        actor,
        'POST',
        forms,
        { ...start(), ownerId: other.id },
        400,
        'VALIDATION_ERROR',
      );
      await h.call(
        actor,
        'POST',
        forms,
        { ...start(), ownerId: b.id, inquiryId: x.result.inquiryId },
        400,
        'VALIDATION_ERROR',
      );
      await h.call(
        b,
        'POST',
        forms,
        { ...start(), ownerId: b.id },
        404,
        'NOT_FOUND',
      );
      if (actor === boss) {
        for (const source of [
          { ...mail, channel: 'mail', version: 1 },
          { ...whatsapp, channel: 'whatsapp', version: 1 },
        ]) {
          await h.call(
            actor,
            'POST',
            forms,
            { ...start(), source },
            403,
            'AUTH_FORBIDDEN',
          );
        }
      } else {
        const source =
          actor === manager
            ? { ...mail, channel: 'mail', version: 1 }
            : { ...whatsapp, channel: 'whatsapp', version: 1 };
        const fromInbox = await h.call<Task>(
          actor,
          'POST',
          forms,
          { ...start(), source },
          201,
        );
        const linked = await h.call<Task>(
          actor,
          'POST',
          forms + '/' + fromInbox.id + '/confirm',
          { version: fromInbox.version, confirm: true },
          201,
        );
        const assigned = await h.call<{ ownerId: string }>(
          actor,
          'GET',
          '/website/inquiries/' + linked.result.inquiryId,
        );
        assert.equal(assigned.ownerId, b.id);
        await h.db.query(
          "UPDATE website_inquiries SET status='archived' WHERE id=$1",
          [linked.result.inquiryId],
        );
        await h.call(
          actor,
          'POST',
          forms,
          { ...start(), inquiryId: linked.result.inquiryId },
          403,
          'AUTH_FORBIDDEN',
        );
      }
      for (const create of [true, false]) {
        const expected = create ? b.id : a.id;
        const task = await h.call<Task>(
          actor,
          'POST',
          forms,
          {
            ...start(),
            ...(create
              ? { ownerId: expected }
              : { inquiryId: x.result.inquiryId }),
          },
          201,
        );
        assert.equal(
          task.state,
          'ready',
          JSON.stringify(task.payload.preview.issues),
        );
        const url = forms + '/' + task.id;
        await h.call(b, 'GET', url, undefined, 404, 'NOT_FOUND');
        const input = { version: task.version, confirm: true };
        const saved = await h.call<Task>(
          actor,
          'POST',
          url + '/confirm',
          input,
          201,
        );
        const retry = await h.call<Task>(
          actor,
          'POST',
          url + '/confirm',
          input,
          201,
        );
        assert.deepEqual(retry.result, saved.result);
        if (!create) assert.equal(saved.result.inquiryId, x.result.inquiryId);
        const inquiry = await h.call<{ ownerId: string; businessUnit: string }>(
          actor,
          'GET',
          '/website/inquiries/' + saved.result.inquiryId,
        );
        assert.equal(inquiry.ownerId, expected);
        assert.equal(inquiry.businessUnit, 'website');
      }
    }
    {
      const guided = async (actor: Actor = a) =>
        h.call<Session>(
          actor,
          'POST',
          base + '/sessions',
          { intake: true },
          201,
        );
      const detail = (id: string) =>
        h.call<Session>(a, 'GET', base + '/sessions/' + id);
      const session = await guided();
      assert.equal(session.intake, true);
      const greeting = await detail(session.id);
      assert.equal(greeting.intake, true);
      assert.equal(greeting.rounds, 0);
      assert.equal(greeting.turns.length, 1);
      assert.match(greeting.turns[0].answer, /称呼/);
      const message = {
        requestId: randomUUID(),
        question:
          "Hi, I'm Alice Walker. We need a car on June 4 and 5, 2027 in Kunming.",
      };
      const input = { ...message, sessionId: session.id, asOriginal: true };
      const path = base + '/sessions/' + session.id + '/turns';
      await h.call(a, 'POST', path, message, 400, 'VALIDATION_ERROR');
      await h.call(
        a,
        'POST',
        formsPath,
        { ...input, source: { channel: 'mail', ...mail, version: 1 } },
        400,
        'VALIDATION_ERROR',
      );
      general = undefined;
      formStub.output = {
        plannedDays: 2,
        requirements: '昆明包车',
        serviceDates: ['2027-06-04', '2027-06-05'],
        days: [
          {
            number: 1,
            through: 2,
            city: '测试城',
            basis: 'June 4 and 5, 2027 in Kunming',
          },
        ],
        text: '还需要安排酒店吗？',
      };
      const count = Number(calls);
      const draft = await h.call<Task>(a, 'POST', formsPath, input, 201);
      const response = await detail(session.id);
      const check = response.turns[1];
      assert.equal(check.state, 'done', check.answer);
      assert.equal(check.metrics.intake, true);
      assert.equal(check.metrics.formId, draft.id);
      assert.equal(check.metrics.resources, undefined);
      assert.deepEqual(check.sources, []);
      assert.match(check.answer, /请补充客源国家或地区/);
      assert.doesNotMatch(check.answer, /酒店|称呼|测试城/);
      assert.equal(response.intakeRecords.length, 1);
      assert(!JSON.stringify(response.intakeRecords).includes('Alice'));
      const detailUrl = recordPath(session.id, message.requestId);
      const record = await h.call<RecordDetail>(a, 'GET', detailUrl);
      assert.equal(record.question, message.question);
      assert.equal(record.rawReply, JSON.stringify(formStub.output));
      assert.equal(record.answer, check.answer);
      assert(!JSON.stringify(record).includes('sk-synthetic'));
      assert(!JSON.stringify(record.request).includes('Alice'));
      assert.deepEqual(
        record.request,
        (
          JSON.parse(formStub.inputs.at(-1)!) as { messages: unknown[] }
        ).messages.slice(1),
      );
      await h.call(b, 'GET', detailUrl, undefined, 404, 'NOT_FOUND');
      await h.call(admin, 'GET', detailUrl, undefined, 404, 'NOT_FOUND');
      await h.call(
        a,
        'GET',
        recordPath(session.id, message.requestId, 0),
        undefined,
        400,
        'VALIDATION_ERROR',
      );
      await h.call(
        a,
        'GET',
        recordPath(session.id, message.requestId, 2),
        undefined,
        404,
        'NOT_FOUND',
      );
      await h.call(a, 'POST', formsPath, input, 201);
      await h.call(
        a,
        'POST',
        formsPath,
        { ...input, requestId: randomUUID() },
        409,
        'CONFLICT',
      );
      assert.equal(calls, count + 1);
      assert.equal(draft.state, 'incomplete');
      assert.equal(draft.payload.fields.country, undefined);
      assert.equal(draft.payload.fields.customerName, 'Alice Walker');
      assert.equal(draft.payload.fields.originalMessage, message.question);
      assert.equal(draft.payload.fields.days?.length, 2);
      assert.deepEqual(draft.payload.preview.questions, [check.answer]);
      assert.equal(draft.payload.fields.startDate, '2027-06-04');
      assert.equal(draft.payload.fields.serviceDates, null);
      assert.deepEqual(draft.payload.original, [message.question]);
      await h.call(
        a,
        'POST',
        formsPath + '/' + draft.id + '/confirm',
        { version: draft.version, confirm: true },
        409,
        'CONFLICT',
      );

      // Keep the independent, historical selection/edit/transfer path covered.
      const ordinary = await h.call<Session>(
        a,
        'POST',
        base + '/sessions',
        {},
        201,
      );
      const ordinaryPath = base + '/sessions/' + ordinary.id + '/turns';
      general = 'chat';
      const originalId = randomUUID();
      await h.call(
        a,
        'POST',
        ordinaryPath,
        { ...message, requestId: originalId },
        201,
      );
      await h.call(
        a,
        'POST',
        formsPath,
        { ...input, sessionId: ordinary.id, requestId: randomUUID() },
        400,
        'VALIDATION_ERROR',
      );
      await h.call(
        a,
        'POST',
        ordinaryPath,
        { ...message, requestId: randomUUID(), intake: true },
        400,
        'VALIDATION_ERROR',
      );
      formStub.output = {
        ...formStub.output,
        country: '马来西亚',
        via: ['没有指定日期的城市'],
      };
      const preview = await h.call<Task>(
        a,
        'POST',
        formsPath,
        {
          sessionId: ordinary.id,
          requestId: randomUUID(),
          messages: [{ turnId: originalId, role: 'user' }],
        },
        201,
      );
      assert.equal(
        preview.state,
        'ready',
        JSON.stringify(preview.payload.preview.issues),
      );
      assert.deepEqual(preview.payload.original, [message.question]);
      assert.deepEqual(preview.payload.preview.questions, [
        '还需要安排酒店吗？',
      ]);
      assert.equal(preview.payload.fields.days!.length, 2);
      assert(
        preview.payload.fields.days!.every(
          (day) => day.depart === '测试城' && day.end === '测试城',
        ),
      );
      const formUrl = formsPath + '/' + preview.id;
      const extractUrl = recordPath(ordinary.id, preview.id);
      const extracted = await h.call<RecordDetail>(a, 'GET', extractUrl);
      assert.deepEqual(
        extracted.original.map((v) => v.text),
        preview.payload.original,
      );
      assert.deepEqual(extracted.fields, preview.payload.fields);
      assert.deepEqual(extracted.invalidFields, [
        { path: ['via'], code: 'missing_day' },
      ]);
      assert(preview.payload.fields.days?.every((d) => d.via.length === 0));
      assert(
        preview.payload.preview.changes.some((line) =>
          line.includes('1 项途经城市'),
        ),
      );
      assert.equal(extracted.rawReply, JSON.stringify(formStub.output));
      assert.equal(extracted.saved, null);
      const initial = dialogue(formStub.inputs.at(-1)!);
      assert.equal(initial.length, 1);
      const hotelReply = '自己订，第二晚住测试城。联系 test@example.test';
      const rideQuestion = '用车要调整吗？';
      const correction = {
        action: 'correct',
        version: preview.version,
        requestId: randomUUID(),
        note: hotelReply,
      };
      formStub.output = {
        days: [{ number: 2, overnight: '测试城', via: 77 }],
        'days[1].city': '未指定的地点',
        text: rideQuestion,
      };
      const first = await h.call<Task>(a, 'PUT', formUrl, correction);
      assert.deepEqual(first.payload.questionsBefore, {
        0: preview.payload.preview.questions,
      });
      assert.equal(first.payload.fields.days![1].overnight, '测试城');
      const changed = await h.call<RecordDetail>(
        a,
        'GET',
        recordPath(ordinary.id, correction.requestId),
      );
      assert.equal(changed.question, correction.note);
      assert.equal(changed.rawReply, JSON.stringify(formStub.output));
      assert.deepEqual(changed.invalidFields, [
        { code: 'invalid_type', path: ['days', 0, 'via'] },
        { code: 'unmapped_field', path: ['days[1].city'] },
      ]);
      assert.deepEqual(changed.before, preview.payload.fields);
      assert.deepEqual(changed.fields, first.payload.fields);
      assert.deepEqual(changed.decoded, {
        days: [{ number: 2, overnight: '测试城' }],
        text: rideQuestion,
        formatIssues: [
          '第 2 天 · 途经城市格式不符，请核对。',
          '部分内容没有对应的填写位置，请对照所选消息核对。',
        ],
      });
      assert(
        first.payload.preview.changes.includes(
          '第 2 天 · 途经城市格式不符，请核对。',
        ),
      );
      assert.deepEqual(first.payload.preview.questions, [rideQuestion]);
      const afterFirst = formStub.inputs.length;
      await h.call<Task>(a, 'PUT', formUrl, correction);
      const manualId = randomUUID();
      const manual = await h.call<Task>(a, 'PUT', formUrl, {
        action: 'correct',
        version: first.version,
        requestId: manualId,
        patch: { title: '手填标题' },
      });
      assert.equal(formStub.inputs.length, afterFirst);
      const byHand = await h.call<RecordDetail>(
        a,
        'GET',
        recordPath(ordinary.id, manualId),
      );
      assert.deepEqual(byHand.manual, { title: '手填标题' });
      assert.equal(byHand.rawReply, undefined);
      assert.equal(byHand.request, undefined);
      assert.equal(byHand.fields?.title, '手填标题');
      const reopened = await h.call<Task>(a, 'GET', formUrl);
      assert.deepEqual(
        reopened.payload.questionsBefore,
        first.payload.questionsBefore,
      );
      assert.equal(reopened.version, manual.version);
      const destination = await h.call<Session>(
        a,
        'POST',
        base + '/sessions',
        {},
        201,
      );
      const moved = await h.call<Task>(a, 'PUT', formUrl, {
        action: 'move',
        version: manual.version,
        sessionId: destination.id,
      });
      formStub.output = { text: '' };
      const second = await h.call<Task>(a, 'PUT', formUrl, {
        action: 'correct',
        version: moved.version,
        requestId: randomUUID(),
        note: '不变。',
      });
      assert.deepEqual(second.payload.questionsBefore, {
        0: preview.payload.preview.questions,
        1: [rideQuestion],
      });
      assert.deepEqual(second.payload.preview.questions, []);
      assert.equal(second.payload.fields.days![1].overnight, '测试城');
      assert(
        second.payload.preview.changes.includes(
          '这次补充后，表单内容没有变化。',
        ),
      );
      const prior = dialogue(formStub.inputs.at(-1)!).at(-2)!;
      assert.equal(prior.role, 'assistant');
      assert.equal(prior.data.text, rideQuestion);
      assert(!('title' in prior.data));
      assert.equal((prior.data as Fields).days![1].overnight, '测试城');
      assert(!('customerName' in prior.data));
      assert(!('contactInfo' in prior.data));
      assert(!('originalMessage' in prior.data));
      const replyOnly = '用车已补，费用需要确认吗？';
      formStub.output = { text: replyOnly };
      const lastNote = '第一天上午出发。';
      const thirdId = randomUUID();
      const third = await h.call<Task>(a, 'PUT', formUrl, {
        action: 'correct',
        version: second.version,
        requestId: thirdId,
        note: lastNote,
      });
      const sent = formStub.inputs.at(-1)!;
      assert(
        !sent.includes('test@example.test') && !sent.includes('Alice Walker'),
      );
      assert(!sent.includes('最后再补一天') && !sent.includes('已修改表单'));
      const turns = dialogue(sent);
      assert.deepEqual(
        turns.map((t) => t.role),
        ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user'],
      );
      assert.deepEqual(turns[0].data.messages, initial[0].data.messages);
      assert.deepEqual(turns[1].data, {
        text: preview.payload.preview.questions[0],
      });
      assert.deepEqual(turns[2].data, {
        note: '自己订，第二晚住测试城。联系 [联系方式已隐藏]',
      });
      assert.deepEqual(turns[3].data, { text: rideQuestion });
      assert.deepEqual(turns[4].data, { note: '不变。' });
      assert.deepEqual(turns[6].data, {
        note: lastNote,
        hasCustomerName: true,
      });
      assert.equal(turns.filter((t) => t.data.draft).length, 0);
      assert.equal(turns.filter((t) => t.data.days).length, 1);
      assert.deepEqual(third.payload.preview.questions, [replyOnly]);
      assert.deepEqual(third.payload.fields, second.payload.fields);
      assert(
        third.payload.preview.changes.includes(
          '这次补充后，表单内容没有变化。',
        ),
      );
      const current = turns[5].data as Fields;
      assert(!('title' in current));
      assert.equal(current.days![1].overnight, '测试城');
      assert.deepEqual(third.payload.corrections, [
        hotelReply,
        '不变。',
        lastNote,
      ]);
      assert.equal(formStub.inputs.length, afterFirst + 2);
      formStub.noBalance = true;
      const noBalanceId = randomUUID();
      const notBilled = await h.call<Task>(
        a,
        'PUT',
        formsPath + '/' + draft.id,
        {
          action: 'correct',
          version: draft.version,
          requestId: noBalanceId,
          note: '两位同行。',
        },
      );
      formStub.noBalance = false;
      const unpaid = await h.call<RecordDetail>(
        a,
        'GET',
        recordPath(session.id, noBalanceId),
      );
      assert.equal(unpaid.stage, 'request');
      assert.equal(unpaid.rawReply, undefined);
      assert(unpaid.problem?.includes('余额不足'));
      assert.deepEqual(notBilled.payload.questionsBefore, {
        0: draft.payload.preview.questions,
      });
      formStub.output = { country: '马来西亚' };
      const resumed = await h.call<Task>(a, 'PUT', formsPath + '/' + draft.id, {
        action: 'correct',
        version: notBilled.version,
        requestId: randomUUID(),
        note: '马来西亚。',
      });
      assert.deepEqual(resumed.payload.corrections, [
        '两位同行。',
        '马来西亚。',
      ]);
      const resumedInput = dialogue(formStub.inputs.at(-1)!);
      assert.equal(resumedInput.length, 1);
      assert.equal(resumedInput[0].data.本次补充, '马来西亚。');
      assert.equal(
        resumedInput[0].data.上次提问,
        notBilled.payload.preview.questions.join('\n'),
      );
      assert.deepEqual(
        resumed.payload.questionsBefore?.[1],
        notBilled.payload.preview.questions,
      );
      assert(!formStub.inputs.at(-1)!.includes(rideQuestion));
      const saved = await h.call<Task>(
        a,
        'POST',
        formsPath + '/' + preview.id + '/confirm',
        { version: third.version, confirm: true },
        201,
      );
      const created = await h.call<WebsiteItinerary>(
        a,
        'GET',
        '/website/itineraries/' + saved.result.itineraryId,
      );
      assert.equal(created.duration, 2);
      checkCityDays(created.days, 2);
      assert.equal(created.title, '手填标题');
      const savedUrl = recordPath(destination.id, thirdId);
      const final = await h.call<RecordDetail>(a, 'GET', savedUrl);
      assert.deepEqual(final.saved?.plan.days, created.days);
      assert.equal(final.saved?.inquiry.id, saved.result.inquiryId);
      assert.equal(final.saved?.plan.vehiclePrices, undefined);
      assert.deepEqual(final.fields, third.payload.fields);
      assert.deepEqual(
        final.request,
        (JSON.parse(sent) as { messages: unknown[] }).messages.slice(1),
      );
      assert.equal(
        (await h.call<RecordDetail>(a, 'GET', extractUrl)).rawReply,
        extracted.rawReply,
      );
      await h.call(
        a,
        'GET',
        recordPath(session.id, thirdId),
        undefined,
        404,
        'NOT_FOUND',
      );
      const currentActor = await h.call<AuthenticatedUser>(
        a,
        'GET',
        '/auth/me',
      );
      await assert.rejects(
        h.get(Forms).record(
          {
            ...currentActor,
            permissions: currentActor.permissions.filter(
              (p) => p !== 'website:itinerary:list',
            ),
          },
          destination.id,
          thirdId,
          { attempt: '1' },
        ),
        { code: 'AUTH_FORBIDDEN' },
      );
      await h.db.query(
        "UPDATE website_ai_forms SET result=jsonb_set(result,'{itineraryId}',to_jsonb($2::uuid)) WHERE id=$1",
        [preview.id, randomUUID()],
      );
      await h.call(a, 'GET', savedUrl, undefined, 404, 'NOT_FOUND');
      await h.db.query(
        "UPDATE website_ai_forms SET result=jsonb_set(result,'{itineraryId}',to_jsonb($2::uuid)) WHERE id=$1",
        [preview.id, created.id],
      );
      await h.db.query('UPDATE website_inquiries SET owner_id=$2 WHERE id=$1', [
        saved.result.inquiryId,
        b.id,
      ]);
      await h.call(a, 'GET', savedUrl, undefined, 404, 'INQUIRY_NOT_FOUND');
      await h.call(b, 'GET', savedUrl, undefined, 404, 'NOT_FOUND');

      // Correct and save using only this inquiry's conversation.
      formStub.output = {
        country: '马来西亚',
        pax: 2,
        resetDays: '每天在哪里还没定',
        text: '要不要调整酒店？',
      };
      const updated = await h.call<Task>(a, 'PUT', formsPath + '/' + draft.id, {
        action: 'correct',
        version: resumed.version,
        requestId: randomUUID(),
        note: 'Alice 来自马来西亚，两位，每天在哪里还没定。',
      });
      assert.deepEqual(updated.payload.fields.days, []);
      assert.doesNotMatch(formStub.inputs.at(-1)!, /Alice|Walker/);
      const delta = dialogue(formStub.inputs.at(-1)!);
      assert.equal(delta.length, 1);
      assert.equal(delta[0].role, 'user');
      assert(!('上次提问' in delta[0].data));
      assert.match(String(delta[0].data.本次补充), /来自马来西亚/);
      assert(delta[0].data.已填资料);
      assert.doesNotMatch(JSON.stringify(delta), /We need a car/);
      assert.equal(
        updated.state,
        'ready',
        JSON.stringify(updated.payload.preview.issues),
      );
      assert.equal(updated.payload.fields.originalMessage, message.question);
      assert.deepEqual(updated.payload.preview.questions, []);
      assert.match((await detail(session.id)).turns.at(-1)!.answer, /确认创建/);
      const reviseIntake = (task: Task, note: string) =>
        h.call<Task>(a, 'PUT', formsPath + '/' + task.id, {
          version: task.version,
          action: 'correct',
          requestId: randomUUID(),
          note,
        });
      formStub.output = {
        current: { days: [{ number: 2, overnight: '测试城' }] },
      };
      const echoed = await reviseIntake(updated, '第二天住测试城。');
      assert.equal(echoed.state, 'incomplete');
      assert.match(echoed.payload.preview.questions.join(''), /没能录入/);
      assert.deepEqual(echoed.payload.fields.days, []);
      formStub.output = { days: [{ number: 2, overnight: '测试城' }] };
      const skipped = await reviseIntake(echoed, '第二天住测试城。');
      assert.equal(skipped.state, 'incomplete');
      assert.match(skipped.payload.preview.questions.join(''), /D2/);
      assert.deepEqual(skipped.payload.fields.days, []);
      await h.call(
        a,
        'POST',
        formsPath + '/' + skipped.id + '/confirm',
        { version: skipped.version, confirm: true },
        409,
        'CONFLICT',
      );
      formStub.output = { pax: 4 };
      const onlyCount = await reviseIntake(skipped, '同行四人。');
      assert.equal(onlyCount.state, 'incomplete');
      assert.match(onlyCount.payload.preview.questions.join(''), /D2/);
      formStub.output = {
        days: [{ basis: '第二晚住测试城', number: 2, overnight: '测试城' }],
      };
      const restored = await reviseIntake(onlyCount, '第二晚住测试城。');
      assert.equal(restored.state, 'ready');
      assert.equal(restored.payload.fields.days?.[0].overnight, '测试城');
      assert.equal(restored.payload.fields.pax, 4);
      formStub.output = {
        plannedDays: 3,
        startDate: '2027-06-04',
        endDate: '2027-06-05',
      };
      const conflict = await h.call<Task>(
        a,
        'PUT',
        formsPath + '/' + draft.id,
        {
          action: 'correct',
          version: restored.version,
          requestId: randomUUID(),
          note: '服务3天，6月4号到5号。',
        },
      );
      assert.equal(conflict.state, 'incomplete');
      assert.doesNotMatch(formStub.inputs.at(-1)!, /Alice|Walker/);
      assert.match(conflict.payload.preview.questions.join(''), /不符/);
      formStub.output = { plannedDays: 2, endDate: '2027-06-05', pax: 3 };
      const finalId = randomUUID();
      const ready = await h.call<Task>(a, 'PUT', formsPath + '/' + draft.id, {
        action: 'correct',
        version: conflict.version,
        requestId: finalId,
        note: '3人，还是2天，服务到5号。',
      });
      assert.equal(
        ready.state,
        'ready',
        JSON.stringify(ready.payload.preview.issues),
      );
      const confirmation = { version: ready.version, confirm: true };
      const confirmPath = formsPath + '/' + draft.id + '/confirm';
      const order = await h.call<Task>(
        a,
        'POST',
        confirmPath,
        confirmation,
        201,
      );
      const same = await h.call<Task>(
        a,
        'POST',
        confirmPath,
        confirmation,
        201,
      );
      assert.deepEqual(order.result, same.result);
      assert.equal((await detail(session.id)).intakeClosed, true);
      const recorded = await h.call<RecordDetail>(
        a,
        'GET',
        recordPath(session.id, finalId),
      );
      assert.equal(recorded.saved?.inquiry.pax, 3);
      assert.equal(recorded.saved?.plan.days.length, 2);
      assert.equal(recorded.saved?.inquiry.requirements, message.question);
      await h.call(
        a,
        'POST',
        formsPath,
        { ...input, requestId: randomUUID() },
        409,
        'CONFLICT',
      );
      const remove = await detail(ordinary.id);
      await h.call(a, 'DELETE', base + '/sessions/' + ordinary.id, {
        version: remove.version,
        confirm: true,
        references: [],
      });
      assert.deepEqual(
        await h.db.query(
          'SELECT turn_id FROM website_ai_intake_records WHERE form_id=$1',
          [preview.id],
        ),
        [],
      );

      const missingNameSession = await guided();
      formStub.output = {
        country: '马来西亚',
        plannedDays: 3,
        requirements: '三天包车',
      };
      const unnamed = await h.call<Task>(
        a,
        'POST',
        formsPath,
        {
          requestId: randomUUID(),
          sessionId: missingNameSession.id,
          question: '马来西亚，包车三天。',
        },
        201,
      );
      assert.equal(unnamed.state, 'incomplete');
      assert.match(
        unnamed.payload.preview.questions.join(''),
        /请补充客户称呼/,
      );
      const beforeName = formStub.inputs.length;
      const named = await reviseIntake(unnamed, 'Tina Summers');
      assert.equal(named.state, 'ready');
      assert.equal(named.payload.fields.customerName, 'Tina Summers');
      assert.equal(formStub.inputs.length, beforeName);
      await h.call(a, 'PUT', formsPath + '/' + named.id, {
        version: named.version,
        action: 'cancel',
      });
      const retrySession = await guided();
      const retry = {
        ...input,
        sessionId: retrySession.id,
        requestId: randomUUID(),
      };
      formStub.raw = '  {"text":"未完成" ';
      const invalid = formStub.raw;
      const partial = await h.call<Task>(a, 'POST', formsPath, retry, 201);
      formStub.raw = undefined;
      const bad = await h.call<RecordDetail>(
        a,
        'GET',
        recordPath(retrySession.id, retry.requestId),
      );
      assert.equal(bad.rawReply, invalid);
      assert.equal(bad.stage, 'json');
      await h.call(a, 'PUT', formsPath + '/' + partial.id, {
        version: partial.version,
        action: 'cancel',
      });
      const retried = await detail(retrySession.id);
      await h.call(a, 'DELETE', base + '/sessions/' + retrySession.id, {
        version: retried.version,
        confirm: true,
        references: [],
      });
      assert.deepEqual(
        await h.db.query(
          'SELECT turn_id FROM website_ai_intake_records WHERE turn_id=$1',
          [retry.requestId],
        ),
        [],
      );
    }
    formStub.output = { requirements: '云南游' };
    await checkFormMessages(a, b, formStub);
    await checkPartialSchedule(a, formStub, true);
    await checkPartialSchedule(a, formStub, false);
    await checkLaterDuration(a, formStub);
    await checkTravelEntry(a, b, formStub);
    await checkBilling(admin, manager, settings);
    console.log(
      'Assistant upgrade and isolation passed',
      h.requests,
      'HTTP checks',
    );
  } finally {
    globalThis.fetch = real;
    await h.close();
  }
}
void main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
