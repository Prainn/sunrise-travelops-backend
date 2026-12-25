import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { IsolationHarness } from './business-isolation.harness';
import { ReviewSettings } from '../src/ai-review/review-settings.service';
import { WebsiteService } from '../src/website/website.service';
import { callContext } from '../src/ai-review/call-meter';
const h = new IsolationHarness({}, { aiReview: true, operationAudit: true });
const base = '/website/assistant';
const real = globalThis.fetch;
type Task = {
  id: string;
  version: number;
  state: string;
  payload: { preview: { issues: string[] } };
  result: { inquiryId: string; itineraryId: string };
};
type Session = {
  id: string;
  version: number;
  rounds: number;
  turns: {
    answer: string;
    state: string;
    sources: unknown[];
    metrics: Record<string, unknown>;
  }[];
};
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
    let general: 'identity' | 'chat' | undefined;
    let sawModel = false;
    globalThis.fetch = (url, init) => {
      assert(typeof url === 'string');
      if (url.startsWith(h.url)) return real(url, init);
      assert.equal(url, 'https://api.deepseek.com/chat/completions');
      const step = callContext.getStore()?.step;
      assert(typeof init?.body === 'string');
      assert(!init.body.includes('13800138000'));
      if (step === 'answer') assert(!init.body.includes(resultId));
      if (general && step === 'answer')
        sawModel = init.body.includes('deepseek-flash');
      calls++;
      const answer =
        step === 'route'
          ? general
            ? { scope: general }
            : { scope: 'knowledge', terms: ['避峰'] }
          : step === 'form'
            ? {
                country: '马来西亚',
                plannedDays: 1,
                requirements: '测试城一日游',
                days: [{ number: 1, depart: '测试城', end: '测试城' }],
              }
            : step === 'extract'
              ? {
                  rows: [
                    {
                      i: 0,
                      items: [
                        {
                          kind: 'knowledge',
                          title: '避峰',
                          body: '早点出发',
                          evidence: '早点出发',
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
              message: { content: JSON.stringify(answer) },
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
    await h.call(manager, 'POST', entry + '/approve', { version: 2 }, 201);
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
    await h.call(
      a,
      'GET',
      base + '/sessions?keyword=' + encodeURIComponent('避峰'),
    );
    await h.call(a, 'GET', base + '/entries?view=live');
    await h.call(manager, 'GET', base + '/entries?view=review');
    await h.call(manager, 'GET', base + '/entries/' + resultId + '/history');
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
    const task = await h.call<Task>(
      a,
      'POST',
      base + '/forms',
      { sessionId: s.id, requestId: randomUUID(), messages: [q.requestId] },
      201,
    );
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
        messages: [q.requestId],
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
    assert.equal(empty.list[0].lifetimeTokens, null);
    assert.equal(empty.list[0].lifetimeCost, null);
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
