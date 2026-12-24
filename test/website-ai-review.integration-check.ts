import assert from 'node:assert/strict';
import { HttpAdapterHost } from '@nestjs/core';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { IsolationHarness } from './business-isolation.harness';
import { WEBSITE_PRICE_CATEGORIES } from '../src/website/website-price';
import { saveWebsiteDetails } from '../src/website/website.persistence';
import type {
  WebsiteConfig,
  WebsitePreview,
} from '../src/website/website.types';
import type { UsageSummary } from '../src/ai-review/review-usage-summary';
const origin = 'http://127.0.0.1';
const h = new IsolationHarness({ CORS_ORIGIN: origin }, { aiReview: true });
type Frame = {
  type: string;
  status: string;
  reviewId: string;
  steps: { note: string | null; state: string; images?: { total: number } }[];
};
function watch(reviewId: string, accessToken: string, view = 'itinerary') {
  const server = h.get(HttpAdapterHost).httpAdapter.getHttpServer() as Server;
  const { port } = server.address() as AddressInfo;
  const ws = new WebSocket(
    'ws://127.0.0.1:' + port + '/api/website/ai-review-progress',
    { origin },
  );
  const frames: Frame[] = [];
  let first!: () => void;
  const received = new Promise<void>((resolve) => {
    first = resolve;
  });
  const closed = new Promise<number>((resolve, reject) => {
    const deadline = setTimeout(() => ws.terminate(), 12000);
    ws.once('close', (code) => {
      clearTimeout(deadline);
      resolve(code);
    });
    ws.once('error', reject);
  });
  ws.on('message', (bytes: Buffer) => {
    frames.push(JSON.parse(bytes.toString()) as Frame);
    first();
  });
  ws.once('open', () =>
    ws.send(JSON.stringify({ type: 'subscribe', reviewId, view, accessToken })),
  );
  return { ws, frames, closed, received: Promise.race([received, closed]) };
}
async function main() {
  const thread = randomUUID();
  await h.start({
    from: 1796256036000,
    seed: async () => {
      await h.db.query(
        "INSERT INTO mail_threads(id,mailbox,subject,customer_email,has_inbound,last_at) VALUES($1,'biz@lynxtour.cn','Existing','client@example.test',true,now())",
        [thread],
      );
    },
  });
  assert.equal((await h.db.runMigrations()).length, 0);
  const mango = await h.actor('headquarters', 'ROOT', null, undefined, 'mango'),
    manager = await h.actor('website', 'BUSINESS_MANAGER'),
    owner = await h.actor('website'),
    other = await h.actor('website');
  const summaryPath = '/website/ai-reviews/usage-summary';
  const emptySummary = {
    recordCount: 0,
    totalTokens: 0,
    estimatedCost: 0,
    currency: 'CNY',
    unknownTokenRecords: 0,
    unknownCostRecords: 0,
    repricedUsdRecords: 0,
  };
  assert.deepEqual(await h.call(manager, 'GET', summaryPath), emptySummary);
  await h.call(owner, 'GET', summaryPath, undefined, 403, 'AUTH_FORBIDDEN');
  const settings = '/website/ai-reviews/settings';
  const s = await h.call<{
    version: number;
    enabled: boolean;
    prompt: string;
    model: string;
    canManage: boolean;
  }>(manager, 'GET', settings);
  assert(!s.enabled && !s.canManage && s.prompt.includes('逐晚住宿'));
  const cfg = {
    version: s.version,
    prompt: s.prompt,
    model: s.model,
    enabled: true,
    translationEnabled: false,
    polishEnabled: false,
    suggestionEnabled: false,
    messageTranslationEnabled: false,
    apiKey: 'isolated-fixture',
  };
  await h.call(manager, 'PUT', settings, cfg, 403, 'AUTH_FORBIDDEN');
  await h.call(other, 'GET', settings, undefined, 403, 'AUTH_FORBIDDEN');
  const realFetch = global.fetch;
  let reviews = 0;
  const longSummary = '双床。'.repeat(7000);
  let enteredFinalReview!: () => void;
  let finishFinalReview!: () => void;
  const finalReviewStarted = new Promise<void>((resolve) => {
    enteredFinalReview = resolve;
  });
  const finalReportReady = new Promise<void>((resolve) => {
    finishFinalReview = resolve;
  });
  let release: () => void = () => {};
  const waiting = new Promise<void>((r) => {
    release = r;
  });
  global.fetch = async (url, init) => {
    if (url !== 'https://api.deepseek.com/chat/completions')
      return realFetch(url, init);
    assert(typeof init?.body === 'string');
    const req = JSON.parse(init.body) as {
      messages: { content: string }[];
      response_format?: unknown;
      max_tokens: number;
    };
    const probe = !req.response_format;
    assert.equal(req.max_tokens, probe ? 8 : 32_768);
    if (!probe) {
      reviews++;
      const { plan, sources } = JSON.parse(req.messages[1].content) as {
        plan: Pick<WebsitePreview, 'english' | 'chinese'> & {
          inquiry: { requirements: string };
          itinerary: { days: unknown[]; prices: unknown[] };
        };
        sources: { text: string }[];
      };
      for (const output of [plan.english, plan.chinese])
        assert.equal(Object.hasOwn(output, 'noShopping'), reviews !== 1);
      assert.equal(plan.inquiry.requirements, reviews === 4 ? '' : '轻松');
      if (reviews >= 3) {
        assert.deepEqual(sources, []);
        assert.equal(plan.itinerary.days.length, 1);
        assert.equal(plan.itinerary.prices.length, 1);
        assert(
          req.messages[0].content.includes('原始需求为空时直接审查方案本身'),
        );
      } else {
        assert(sources.some((s) => s.text.includes('请安排双床')));
      }
      assert(!req.messages[1].content.includes('client@example.test'));
      if (reviews === 4) {
        enteredFinalReview();
        await finalReportReady;
      } else {
        await waiting;
      }
    }
    const truncated = !probe && reviews === 2;
    const outputTokens = probe ? 8 : truncated ? 32_768 : 20_000;
    return Response.json({
      choices: [
        {
          finish_reason: truncated ? 'length' : 'stop',
          message: {
            content: probe
              ? 'OK'
              : JSON.stringify({
                  summary: longSummary,
                  coverage: reviews >= 3 ? '已查行程与报价' : '已查邮件',
                  severe: [],
                  medium: [],
                  minor: [],
                  warningNotes: ['D1 同一景点出现两次，建议核实安排。'],
                }),
          },
        },
      ],
      usage: {
        prompt_tokens: 110,
        completion_tokens: outputTokens,
        total_tokens: 110 + outputTokens,
        prompt_cache_hit_tokens: 10,
        prompt_cache_miss_tokens: 100,
      },
    });
  };
  try {
    const probe = await h.call<{ ok: boolean; matchesSaved: boolean }>(
      mango,
      'POST',
      '/website/ai-reviews/check-key',
      { apiKey: cfg.apiKey, model: s.model },
    );
    assert(probe.ok && !probe.matchesSaved);
    const saved = await h.call<{
      version: number;
      lastCheck: { matchesSaved: boolean };
    }>(mango, 'PUT', settings, cfg);
    assert(saved.lastCheck.matchesSaved);
    assert(!JSON.stringify(saved).includes(cfg.apiKey));
    const [{ id: countryItemId }] = await h.db.query<{ id: string }[]>(
      "INSERT INTO system_business_dictionary_items(type_id,code,name,english_name) SELECT id,'ISO','隔离','Isolation' FROM system_business_dictionary_types WHERE code='country-region' RETURNING id",
    );
    const inquiry = await h.call(
      owner,
      'POST',
      '/website/inquiries',
      {
        countryItemId,
        customerName: '隔离样例',
        requirements: '轻松',
        plannedDays: 1,
      },
      201,
    );
    const city = randomUUID(),
      plan = randomUUID();
    const [{ config }] = await h.db.query<{ config: WebsiteConfig }[]>(
      "SELECT v.config FROM website_config_versions v JOIN website_config_current c ON c.version=v.version WHERE c.business_unit='website'",
    );
    config.cities = [
      {
        id: city,
        status: 'enabled',
        nameZh: '昆明',
        nameEn: 'Kunming',
        resourceId: null,
      },
    ];
    for (const code of [
      'peak-season',
      'hotel-substitution',
      'no-shopping',
      'optional-not-included',
      'included-service',
    ])
      if (!config.templates.some((t) => t.code === code))
        config.templates.push({
          id: randomUUID(),
          name: code,
          code,
          status: 'enabled',
          zh: '条款',
          en: 'Terms',
        });
    await h.db.query(
      'UPDATE website_config_versions SET config=$1 WHERE version=$2',
      [JSON.stringify(config), config.version],
    );
    await h.db.query(
      "INSERT INTO website_itineraries(id,inquiry_id,code,title,duration,config_version,business_unit,pax) VALUES($1,$2,'WIT-AI','独立站行程',1,$3,'website',2)",
      [plan, inquiry.id, config.version],
    );
    const day = {
      id: randomUUID(),
      dayNumber: 1,
      departCityId: city,
      endCityId: city,
      overnightCityId: null,
      guideLanguage: '',
      items: [1, 2].map(() => ({
        id: randomUUID(),
        attractionId: null,
        nameZh: '公园',
        nameEn: 'Park',
        descriptionZh: '游览公园',
        descriptionEn: 'Visit the park',
        appears: true,
        feeState: 'INCLUDED' as const,
      })),
      legs: [],
      meals: [],
      hotels: [],
      services: [],
    };
    await saveWebsiteDetails(h.db.manager, plan, [day], []);
    const endpoint = '/website/itineraries/' + plan + '/ai-review';
    const state = (includeNoShopping = true) =>
      h.call<{
        eligible: boolean;
        materialStatus: string;
        latest: { id: string } | null;
        reasons: string[];
        warnings: { code: string }[];
        version: number;
        inquiryVersion: number;
      }>(owner, 'GET', endpoint + '?includeNoShopping=' + includeNoShopping);
    const a = await state();
    assert(!a.eligible);
    assert(a.reasons.some((r) => r.includes('校验')));
    await h.db.query(
      'UPDATE mail_threads SET inquiry_id=$1,owner_id=$2 WHERE id=$3',
      [inquiry.id, owner.id, thread],
    );
    await h.db.query(
      `INSERT INTO mail_messages(thread_id,direction,state,subject,sender,body) VALUES($1,'inbound','received','Existing','{"email":"client@example.test"}','请安排双床 client@example.test')`,
      [thread],
    );
    await h.db.query(
      `INSERT INTO mail_attachments(message_id,file_name,size_bytes)
      SELECT m.id,n,100 FROM mail_messages m CROSS JOIN (VALUES ('a.png'),('b.jpg')) f(n) WHERE m.thread_id=$1`,
      [thread],
    );
    const dto = {
      includeNoShopping: false,
      version: a.version,
      inquiryVersion: a.inquiryVersion,
      requestId: randomUUID(),
      acknowledgedWarnings: [] as string[],
    };
    await h.call(owner, 'POST', endpoint, dto, 409, 'CONFLICT');
    assert.equal(reviews, 0);
    await saveWebsiteDetails(
      h.db.manager,
      plan,
      [day],
      [
        {
          vehicleType: null,
          hotelTier: null,
          unitPrice: '100.00',
          priceComponents: WEBSITE_PRICE_CATEGORIES.map((category) => ({
            category,
            unitPrice: category === 'attraction' ? '100' : null,
            showInPdf: false,
          })),
        },
      ],
    );
    const preview = await h.call<WebsitePreview>(
      owner,
      'GET',
      '/website/itineraries/' + plan + '/preview',
    );
    assert.deepEqual(
      preview.issues.filter((i) => i.severity === 'ERROR'),
      [],
    );
    const ready = await state(false);
    assert(ready.eligible);
    assert(ready.warnings.some((w) => w.code === 'VAL-W01'));
    await h.call(
      owner,
      'POST',
      endpoint,
      { ...dto, acknowledgedWarnings: ['wrong'] },
      400,
      'PDF_NOT_READY',
    );
    dto.acknowledgedWarnings = [...new Set(ready.warnings.map((w) => w.code))];
    const [r, dupe] = await Promise.all([
      h.call(owner, 'POST', endpoint, dto, 202),
      h.call(owner, 'POST', endpoint, { ...dto, requestId: randomUUID() }, 202),
    ]);
    assert.equal(r.id, dupe.id);
    const detail = '/website/ai-reviews/' + r.id;
    await h.call(
      other,
      'GET',
      '/website/itinerary-ai-reviews/' + r.id,
      undefined,
      404,
      'INQUIRY_NOT_FOUND',
    );
    for (const denied of [
      watch(r.id, 'invalid'),
      watch(r.id, other.token),
      watch(r.id, owner.token, 'management'),
    ]) {
      assert([4401, 4403].includes(await denied.closed));
      assert.equal(denied.frames.length, 0);
    }
    const live = watch(r.id, owner.token);
    const adminLive = watch(r.id, manager.token, 'management');
    await Promise.all([live.received, adminLive.received]);
    assert.equal(live.frames[0].reviewId, r.id);
    assert.equal(live.frames[0].status, 'running');
    assert.equal(live.frames[0].steps[1].images?.total, 2);
    assert.match(live.frames[0].steps[3].note ?? '', /报价金额/);
    live.ws.close();
    await live.closed;
    const resumed = watch(r.id, owner.token);
    await resumed.received;
    release();
    for (const stream of [resumed, adminLive]) {
      assert.equal(await stream.closed, 1000);
      assert.equal(stream.frames.at(-1)?.status, 'completed');
      assert.deepEqual(Object.keys(stream.frames[0]).sort(), [
        'reviewId',
        'status',
        'steps',
        'type',
      ]);
    }
    let record:
      | {
          status: string;
          usage: { total: number };
          model: string;
          report: { summary: string };
          failure?: string;
        }
      | undefined;
    for (let i = 0; i < 80; i++) {
      record = await h.call(manager, 'GET', detail);
      if (record?.status !== 'running') break;
      await delay(50);
    }
    assert.equal(record?.status, 'completed', record?.failure);
    assert.equal(record.usage.total, 20_110);
    assert.equal(record.report.summary, longSummary);
    assert.equal(reviews, 1);
    const progress = await h.call<{
      steps: {
        images?: {
          state: string;
          total: number;
          processed: number;
          failed: number;
        };
      }[];
    }>(owner, 'GET', '/website/itinerary-ai-reviews/' + r.id);
    assert.deepEqual(progress.steps[1].images, {
      state: 'done',
      total: 2,
      processed: 2,
      failed: 2,
    });
    assert.equal((await state(false)).materialStatus, 'unchanged');
    assert.equal((await state()).materialStatus, 'changed');
    await h.db.query(
      "UPDATE mail_messages SET body='请安排双床，新增接机' WHERE thread_id=$1",
      [thread],
    );
    assert.equal((await state(false)).materialStatus, 'changed');
    const again = await h.call(owner, 'POST', endpoint, dto, 202);
    assert.equal(again.id, r.id);
    const stopped = await h.call(
      owner,
      'POST',
      endpoint,
      { ...dto, includeNoShopping: true, requestId: randomUUID() },
      202,
    );
    let failure:
      | {
          status: string;
          failure: string;
          report: unknown;
          steps: { state: string }[];
          usage: { total: number };
        }
      | undefined;
    for (let i = 0; i < 80; i++) {
      failure = await h.call(
        manager,
        'GET',
        '/website/ai-reviews/' + stopped.id,
      );
      if (failure?.status !== 'running') break;
      await delay(50);
    }
    assert.equal(failure?.status, 'failed');
    const failedStream = watch(stopped.id, manager.token, 'management');
    assert.equal(await failedStream.closed, 1000);
    assert.equal(failedStream.frames[0].status, 'failed');
    assert(failedStream.frames[0].steps.some((s) => s.state === 'failed'));
    assert.equal(failure.usage.total, 32_878);
    assert.equal(failure.failure, '报告达到输出长度上限，未生成完整报告');
    assert.equal(failure.report, null);
    assert(failure.steps.some((s) => s.state === 'failed'));

    const disabled = await h.call<{ version: number }>(mango, 'PUT', settings, {
      ...cfg,
      version: saved.version,
      enabled: false,
      prompt: '新版审查规则',
      model: 'deepseek-v4-pro',
    });
    const old = await h.call<{ prompt: string; model: string }>(
      manager,
      'GET',
      detail,
    );
    assert.equal(old.prompt, s.prompt);
    assert.equal(old.model, s.model);
    const [{ username: ownerUsername }] = await h.db.query<
      { username: string }[]
    >('SELECT username FROM users WHERE id=$1', [owner.id]);
    assert.equal(
      (
        await h.call<{ total: number }>(
          manager,
          'GET',
          '/website/ai-reviews?status=completed&actor=' +
            encodeURIComponent(ownerUsername),
        )
      ).total,
      1,
    );
    await h.call(
      owner,
      'POST',
      endpoint,
      { ...dto, requestId: randomUUID() },
      409,
      'CONFLICT',
    );
    const history = endpoint + '/history';
    const page = await h.call<{ total: number; list: { id: string }[] }>(
      owner,
      'GET',
      history + '?pageSize=1&page=2',
    );
    assert.equal(page.total, 2);
    assert.deepEqual(
      page.list.map((x) => x.id),
      [r.id],
    );
    assert.equal(
      (
        await h.call<{ total: number }>(
          manager,
          'GET',
          '/website/ai-reviews?itineraryId=' + plan,
        )
      ).total,
      2,
    );
    await h.call(other, 'GET', history, undefined, 404, 'INQUIRY_NOT_FOUND');
    await h.db.query(
      "UPDATE website_itineraries SET status='quoted' WHERE id=$1",
      [plan],
    );
    assert.equal(
      (await h.call<{ total: number }>(owner, 'GET', history)).total,
      2,
    );
    assert(!(await state()).eligible);
    await h.db.query(
      "UPDATE website_ai_reviews SET plan=plan-'reviewThreads'-'communicationStamp' WHERE id=$1",
      [r.id],
    );
    await h.db.query('UPDATE mail_threads SET inquiry_id=NULL WHERE id=$1', [
      thread,
    ]);
    assert.equal(
      (await h.call<{ total: number }>(owner, 'GET', history)).total,
      0,
    );
    assert.equal((await state()).latest, null);
    await h.call(
      owner,
      'GET',
      '/website/itinerary-ai-reviews/' + r.id,
      undefined,
      404,
      'NOT_FOUND',
    );
    assert.equal(
      (
        await h.call<{ total: number }>(
          manager,
          'GET',
          '/website/ai-reviews?itineraryId=' + plan,
        )
      ).total,
      2,
    );
    // The recorded initiator and owner can differ, even after reassignment.
    await h.db.query(
      "UPDATE website_ai_reviews SET actor_id=$1,actor_name='原发起人',owner_name='原计调' WHERE id=$2",
      [other.id, r.id],
    );
    await h.db.query("UPDATE users SET nickname='新发起人' WHERE id=$1", [
      other.id,
    ]);
    await h.db.query("UPDATE users SET nickname='新计调' WHERE id=$1", [
      owner.id,
    ]);
    const [{ username: otherUsername }] = await h.db.query<
      { username: string }[]
    >('SELECT username FROM users WHERE id=$1', [other.id]);
    type Names = { id: string; actorName: string; ownerName: string };
    for (const actor of ['新发起人', '原发起人', otherUsername]) {
      const current = await h.call<{ list: Names[] }>(
        manager,
        'GET',
        '/website/ai-reviews?actor=' + encodeURIComponent(actor),
      );
      const row = current.list.find((item) => item.id === r.id);
      assert.equal(row?.ownerName, '新计调');
      assert.equal(row?.actorName, '新发起人');
    }
    await h.db.query('UPDATE users SET deleted_at=now() WHERE id=$1', [
      other.id,
    ]);
    const retained = await h.call<Names>(manager, 'GET', detail);
    assert.equal(retained.actorName, '新发起人');
    assert.equal(retained.ownerName, '新计调');
    assert.equal(reviews, 2);
    const summary = () => h.call<UsageSummary>(mango, 'GET', summaryPath);
    assert.equal((await summary()).totalTokens, 20_110 + 32_878);
    // One completed CNY review and one failed, billable USD review.
    await h.db.query('UPDATE website_ai_reviews SET usage = $1 WHERE id = $2', [
      { total: 4, currency: 'CNY', estimatedCost: 0.123456789 },
      r.id,
    ]);
    await h.db.query(
      "UPDATE website_ai_reviews SET model='deepseek-v4-pro', usage = $1 WHERE id = $2",
      [
        {
          total: 150,
          cacheHit: 50,
          cacheMiss: 80,
          output: 20,
          currency: 'USD',
          estimatedCost: 0.000187,
          unitRatesPerMillion: [0.044, 1.32, 3.96],
        },
        stopped.id,
      ],
    );
    assert.deepEqual(await summary(), {
      ...emptySummary,
      recordCount: 2,
      totalTokens: 154,
      estimatedCost: 0.124731789,
      repricedUsdRecords: 1,
    });
    await h.db.query(
      "UPDATE website_ai_reviews SET usage = usage - 'cacheHit' WHERE id=$1",
      [stopped.id],
    );
    assert.deepEqual(await summary(), {
      ...emptySummary,
      recordCount: 2,
      totalTokens: 154,
      estimatedCost: 0.123456789,
      unknownCostRecords: 1,
    });
    await h.db.query('UPDATE website_ai_reviews SET usage = NULL');
    assert.deepEqual(await summary(), {
      ...emptySummary,
      recordCount: 2,
      totalTokens: null,
      estimatedCost: null,
      unknownCostRecords: 2,
      unknownTokenRecords: 2,
    });
    await h.db.query(
      "UPDATE website_itineraries SET status='draft' WHERE id=$1",
      [plan],
    );
    await h.call(mango, 'PUT', settings, { ...cfg, version: disabled.version });
    const unlinked = await state();
    assert(unlinked.eligible);
    const review = await h.call(
      owner,
      'POST',
      endpoint,
      {
        ...dto,
        includeNoShopping: true,
        requestId: randomUUID(),
      },
      202,
    );
    const stream = watch(review.id, owner.token);
    assert.equal(await stream.closed, 1000);
    const reviewed = await h.call<{
      status: string;
      materials: unknown[];
      plan: { inquiry: { requirements: string } };
    }>(owner, 'GET', '/website/itinerary-ai-reviews/' + review.id);
    assert.equal(reviewed.status, 'completed');
    assert.deepEqual(reviewed.materials, []);
    assert.equal(reviewed.plan.inquiry.requirements, '轻松');
    assert.equal((await state()).materialStatus, 'unchanged');
    await h.db.query(
      "UPDATE website_inquiries SET requirements='' WHERE id=$1",
      [inquiry.id],
    );
    const last = await h.call(
      owner,
      'POST',
      endpoint,
      { ...dto, includeNoShopping: true, requestId: randomUUID() },
      202,
    );
    await Promise.race([
      finalReviewStarted,
      delay(10_000, undefined, { ref: false }).then(() => {
        throw new Error('The simulated model did not receive the final review');
      }),
    ]);
    const closing = h.closeApplication();
    try {
      await h.call(
        owner,
        'POST',
        endpoint,
        { ...dto, requestId: randomUUID() },
        503,
        'INTERNAL_SERVER_ERROR',
      );
    } finally {
      finishFinalReview();
      await closing;
    }
    const [completed] = await h.db.query<
      { status: string; summary: string; tokens: number; rows: number }[]
    >(
      `SELECT status, report->>'summary' AS summary, (usage->>'output')::int AS tokens,
        (SELECT count(*)::int FROM website_ai_reviews) AS rows FROM website_ai_reviews WHERE id=$1`,
      [last.id],
    );
    assert.deepEqual(completed, {
      status: 'completed',
      summary: longSummary,
      tokens: 20_000,
      rows: 4,
    });
    assert.equal(reviews, 4);
    console.log('AI review migration and HTTP checks passed:', h.requests);
  } finally {
    finishFinalReview();
    release();
    global.fetch = realFetch;
  }
}
void main()
  .finally(() => h.close())
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
