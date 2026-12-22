import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { IsolationHarness } from './business-isolation.harness';
import { MailSync } from '../src/mail/mail.sync';
import { MAILBOX } from '../src/mail/mail.types';
import { DeepSeek, reviewUsage } from '../src/ai-review/deepseek';
import { recordTripCardUsage } from '../src/ai-review/review-usage-summary';

const h = new IsolationHarness(
  {
    WHATSAPP_CHAT_ENABLED: 'true',
    WHATSAPP_CHAT_WORKER_ENABLED: 'false',
    WHATSAPP_CHAT_RECEIVE_MODE: 'http',
    WHATSAPP_CHAT_SEND_ENABLED: 'true',
    WHATSAPP_CHAT_ENVIRONMENT: 'test',
    WHATSAPP_CHAT_SPACE_ID: 'test-space',
    WHATSAPP_CHAT_WABA_ID: 'test-waba',
    WHATSAPP_CHAT_PHONE: '0000000000',
    WHATSAPP_CHAT_TEST_RECIPIENTS: 'ZZ.synthetic-contact',
    WHATSAPP_CHAT_HTTP_TOKEN:
      'test-only-http-ingress-token-not-a-production-key',
    WHATSAPP_CHAT_SOURCE_TOKEN:
      'test-only-source-link-token-not-a-production-key',
  },
  { aiReview: true, mail: true },
);
async function main() {
  const thread = randomUUID(),
    source = randomUUID(),
    sender = 'client@example.test';
  await h.start({
    from: 1796256051000,
    seed: async () => {
      await h.db.query(
        "INSERT INTO mail_threads(id,mailbox,subject,customer_email,last_at,has_inbound) VALUES($1,$2,'Existing',$3,now(),true)",
        [thread, MAILBOX, sender],
      );
      await h.db.query(
        `INSERT INTO mail_messages(id,thread_id,provider_id,internet_id,direction,state,subject,sender,reply_to,occurred_at)
 VALUES($1,$2,'saved','original@example.test','inbound','received','Existing','{"email":"Client@Example.test"}','[{"email":"other@example.test"}]',now())`,
        [source, thread],
      );
      await h.db.query(
        "INSERT INTO mail_thread_keys(mailbox,internet_id,thread_id) VALUES($1,'original@example.test',$2)",
        [MAILBOX, thread],
      );
    },
  });
  assert.equal((await h.db.runMigrations()).length, 0);
  const admin = await h.actor('headquarters', 'ROOT', null, undefined, 'mango'),
    manager = await h.actor('website', 'BUSINESS_MANAGER'),
    owner = await h.actor('website'),
    other = await h.actor('website');
  const path = '/mail/threads/' + thread;
  const block = path + '/messages/' + source + '/block';
  const list = '/mail/blacklist?mailbox=' + encodeURIComponent(MAILBOX);
  await h.db.query(
    `INSERT INTO mail_messages(thread_id,actor_id,direction,state,subject,sender,original_id)
 SELECT $1,$2,'outbound',state,'old','{"email":"biz@lynxtour.cn"}',$3 FROM unnest(ARRAY['sent','draft']) state`,
    [thread, owner.id, source],
  );
  await h.call(admin, 'GET', path);
  await h.call(manager, 'GET', list, undefined, 403, 'AUTH_FORBIDDEN');
  await h.call(
    owner,
    'POST',
    block,
    { version: 1, sender },
    403,
    'AUTH_FORBIDDEN',
  );
  await h.call(
    admin,
    'POST',
    block,
    { version: 1, sender: 'other@example.test' },
    409,
    'CONFLICT',
  );
  await h.call(admin, 'POST', block, { version: 3, sender }, 409, 'CONFLICT');
  const { id } = await h.call<{ id: string }>(
    admin,
    'POST',
    block,
    { version: 1, sender },
    201,
  );
  await h.call(admin, 'GET', path, undefined, 404, 'NOT_FOUND');
  assert.equal((await h.call<{ total: number }>(admin, 'GET', list)).total, 1);
  assert.equal(
    (
      await h.call<{ total: number }>(
        admin,
        'GET',
        '/mail/blacklist?mailbox=other%40example.test',
      )
    ).total,
    0,
  );
  const sync = h.get(MailSync);
  const receive = (providerId: string, occurredAt: Date, email = sender) =>
    h.db.transaction((m) =>
      sync.ingest(
        m,
        {
          providerId,
          internetId: providerId + '@example.test',
          refs: ['original@example.test'],
          subject: 'subject',
          sender: { email },
          recipients: [],
          cc: [],
          replyTo: [],
          body: 'message',
          occurredAt,
          isRead: false,
          attachments: [{ id: 'file', name: 'doc.pdf', size: 3 }],
        },
        true,
      ),
    );
  await delay(10);
  const during = new Date();
  await receive('blocked', during);
  await h.call(admin, 'DELETE', '/mail/blacklist/' + id);
  await receive('blocked', during);
  await receive('delayed', during);
  assert.equal(
    (
      await h.db.query<unknown[]>(
        'SELECT id FROM mail_messages WHERE deleted_at IS NULL',
      )
    ).length,
    0,
  );
  assert.equal(
    (await h.db.query<unknown[]>('SELECT id FROM mail_attachments')).length,
    0,
  );
  await delay(10);
  await receive('next', new Date());
  await h.call(admin, 'GET', path, undefined, 404, 'NOT_FOUND');
  assert.equal(
    (
      await h.db.query<unknown[]>(
        'SELECT id FROM mail_messages WHERE deleted_at IS NULL',
      )
    ).length,
    1,
  );
  assert.equal(
    (
      await h.db.query<unknown[]>(
        'SELECT id FROM mail_messages WHERE deleted_at IS NOT NULL',
      )
    ).length,
    3,
  );
  const chat = randomUUID(),
    account = randomUUID(),
    contact = randomUUID();
  await h.db.query(
    "INSERT INTO whatsapp_accounts(id,space_id,waba_id,phone) VALUES($1,'test-space','test-waba','0000000000')",
    [account],
  );
  await h.db.query(
    "INSERT INTO whatsapp_contacts(id,account_id,bsuid,last_inbound_at) VALUES($1,$2,'ZZ.synthetic-contact',now())",
    [contact, account],
  );
  await h.db.query(
    'INSERT INTO whatsapp_conversations(id,account_id,contact_id,owner_id) VALUES($1,$2,$3,$4)',
    [chat, account, contact, owner.id],
  );
  const ids = await h.db.query<{ id: string }[]>(
    `INSERT INTO whatsapp_messages(account_id,conversation_id,direction,source,kind,text,status,occurred_at)
 SELECT $1,$2,'inbound','customer','text','Hello '||i,'received',now() FROM generate_series(1,21)i RETURNING id`,
    [account, chat],
  );
  const prefix = '/whatsapp/conversations/' + chat;
  const trans = prefix + '/messages/' + ids[6].id + '/translation',
    suggest = prefix + '/suggestion',
    pref = '/whatsapp/assistant',
    settings = '/website/ai-reviews/settings',
    cost = '/website/ai-reviews/cost-overview';
  const cfg = await h.call<{ version: number; prompt: string; model: string }>(
    admin,
    'GET',
    settings,
  );
  const config = {
    version: cfg.version,
    prompt: cfg.prompt,
    model: 'deepseek-v4-pro',
    enabled: false,
    translationEnabled: false,
    polishEnabled: false,
    suggestionEnabled: true,
    messageTranslationEnabled: true,
  };
  await h.call(manager, 'PUT', settings, config, 403, 'AUTH_FORBIDDEN');
  for (const suggestionEnabled of [false, true]) {
    await h.call(
      admin,
      'PUT',
      settings,
      {
        ...config,
        suggestionEnabled,
        messageTranslationEnabled: !suggestionEnabled,
      },
      400,
      'VALIDATION_ERROR',
    );
  }
  const input = { ...config, apiKey: 'isolated-fixture' };
  for (const field of ['suggestionEnabled', 'messageTranslationEnabled']) {
    await h.call(
      admin,
      'PUT',
      settings,
      { ...input, [field]: undefined },
      400,
      'VALIDATION_ERROR',
    );
  }
  const updated = await h.call<typeof config & { hasKey: boolean }>(
    admin,
    'PUT',
    settings,
    input,
  );
  assert.equal(updated.version, cfg.version + 1);
  assert.equal(updated.hasKey, true);
  assert.equal(updated.suggestionEnabled, true);
  assert.equal(updated.messageTranslationEnabled, true);
  assert.equal(updated.model, config.model);
  assert(!('apiKey' in updated));
  await h.call(
    admin,
    'PUT',
    settings,
    { ...config, suggestionEnabled: false, prompt: 'stale edit' },
    409,
    'CONFLICT',
  );
  assert.deepEqual(await h.call(admin, 'GET', settings), updated);
  await h.call(owner, 'GET', cost, undefined, 403, 'AUTH_FORBIDDEN');
  await h.call(
    manager,
    'GET',
    cost + '?from=2026-12-02&to=2026-12-01',
    undefined,
    400,
    'VALIDATION_ERROR',
  );
  await h.call(other, 'POST', trans, {}, 404, 'NOT_FOUND');
  await h.call(owner, 'POST', suggest, { draft: 'Good' }, 409, 'CONFLICT');
  await h.call(owner, 'PUT', pref, { enabled: true });
  assert.equal(
    (await h.call<{ enabled: boolean }>(other, 'GET', pref)).enabled,
    false,
  );
  const provider = h.get(DeepSeek);
  let calls = 0;
  provider.complete = async (_key, model, _system, input, mode) => {
    calls++;
    assert.equal(model, config.model);
    let emptyDraft = false;
    if (mode === 'translation') {
      assert.match(input, /^Hello [67]$/);
    } else if (mode === 'language-review') {
      assert.match(_system, /目标语言是简体中文/);
      assert.deepEqual(JSON.parse(input), {
        source: 'Hello 7',
        result: '你好 7',
      });
    } else {
      assert.equal(mode, 'suggestion');
      const payload = JSON.parse(input) as {
        messages: { text: string }[];
        draft: string;
      };
      assert.deepEqual(
        payload.messages.map((m) => m.text),
        Array.from({ length: 20 }, (_, i) => 'Hello ' + (i + 2)),
      );
      emptyDraft = payload.draft === '';
      if (!emptyDraft) assert.equal(payload.draft, 'Good');
    }
    await delay(40);
    return {
      finishReason: input === 'Hello 6' ? 'length' : 'stop',
      content: JSON.stringify(
        mode === 'language-review'
          ? { consistent: true, unitsCorrect: true, missing: [], extra: [] }
          : mode === 'translation'
            ? { target: 'zh', translation: '你好 7' }
            : {
                mode: 'append',
                language: 'en',
                suggestion: emptyDraft ? ' Good morning!' : ' morning!',
                zh: '早上好！',
              },
      ),
      usage: reviewUsage(
        model,
        {
          prompt_tokens: 1000,
          completion_tokens: 100,
          total_tokens: 1100,
          prompt_cache_hit_tokens: 0,
        },
        new Date('2026-12-01T12:00:00+08:00'),
      ),
    };
  };
  const t = await Promise.all(
    [owner, manager].map((u) =>
      h.call<{ cached: boolean; translation: string }>(u, 'POST', trans, {}),
    ),
  );
  assert.equal(t.filter((x) => x.cached).length, 1);
  assert(t.every((x) => x.translation === '你好 7'));
  assert.equal(calls, 2);
  assert.deepEqual(await h.call(owner, 'POST', suggest, { draft: 'Good' }), {
    mode: 'append',
    suggestion: ' morning!',
    zh: '早上好！',
  });
  for (const invalid of [
    {},
    { draft: null },
    { draft: '   ' },
    { draft: 'a'.repeat(4097) },
  ])
    await h.call(owner, 'POST', suggest, invalid, 400, 'VALIDATION_ERROR');
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await h.call(owner, 'POST', suggest, { draft: '' }), {
      mode: 'append',
      suggestion: 'Good morning!',
      zh: '早上好！',
    });
  }
  assert.equal(calls, 4);
  await h.db.query(
    "UPDATE whatsapp_contacts SET last_inbound_at=now()-interval '25 hours' WHERE id=$1",
    [contact],
  );
  await h.call(owner, 'POST', suggest, { draft: '' }, 409, 'CONFLICT');
  await h.call(owner, 'POST', trans, {});
  assert.equal(calls, 4);
  const summary = await h.call<{
    list: { totalTokens: number }[];
    total: { totalTokens: number; estimatedCost: string };
  }>(manager, 'GET', cost);
  assert.deepEqual(
    summary.list.map((x) => x.totalTokens),
    [0, 0, 2200, 2200, 0],
  );
  assert.equal(summary.total.estimatedCost, '0.02');
  assert.equal(summary.total.totalTokens, 4400);
  assert.equal(
    (await h.call<typeof summary>(manager, 'GET', cost + '?to=2000-01-01'))
      .total.totalTokens,
    0,
  );
  const truncated = prefix + '/messages/' + ids[5].id + '/translation';
  await h.call(owner, 'POST', truncated, {}, 502, 'INTERNAL_SERVER_ERROR');
  assert.equal(
    (await h.call<typeof summary>(manager, 'GET', cost)).total.totalTokens,
    5500,
  );
  assert.equal(
    (
      await h.db.query<unknown[]>(
        'SELECT message_id FROM whatsapp_message_translations',
      )
    ).length,
    1,
  );
  await h.db.query(
    `INSERT INTO website_language_tasks (identity_id,actor_id,actor_name,username,request_id,mode,direction,input,model,usage,failure,status,created_at)
  VALUES ($1,$2,'fixture','fixture',gen_random_uuid(),'translate','auto','hello','deepseek-flash','{"total":150,"input":100,"output":50,"estimatedCost":0.015}','fixture','failed','2001-01-01T16:00:00Z')`,
    [owner.identityId, owner.id],
  );
  const day = await h.call<typeof summary>(
    manager,
    'GET',
    cost + '?from=2001-01-02&to=2001-01-02',
  );
  assert.equal(day.list[1].totalTokens, 150);
  assert.equal(day.total.estimatedCost, '0.02');
  assert.equal(
    (await h.call<typeof summary>(manager, 'GET', cost + '?to=2001-01-01'))
      .total.totalTokens,
    0,
  );
  await assert.rejects(
    h.db.query(
      "INSERT INTO whatsapp_ai_usage_daily(day,feature,total_tokens) VALUES ('2000-01-01','translation',-1)",
    ),
    /check constraint/,
  );
  const cardStart = new Date('2001-01-01T16:00:00Z');
  const cardUsage = reviewUsage(
    'deepseek-flash',
    {
      prompt_tokens: 1800,
      prompt_cache_hit_tokens: 0,
      completion_tokens: 300,
      total_tokens: 2100,
    },
    cardStart,
  );
  await Promise.all(
    [cardUsage, cardUsage, null].map((u) =>
      recordTripCardUsage(h.db, cardStart, u),
    ),
  );
  await recordTripCardUsage(h.db, new Date(cardStart.getTime() - 1), null);
  const withCard = await h.call<typeof summary>(
    manager,
    'GET',
    cost + '?from=2001-01-02&to=2001-01-02',
  );
  assert.deepEqual(withCard.list[4], {
    feature: 'tripCard',
    inputTokens: 3600,
    outputTokens: 600,
    totalTokens: 4200,
    estimatedCost: '0.01',
  });
  assert.equal(withCard.total.totalTokens, 4350);
  assert.equal(withCard.total.estimatedCost, '0.02');
  const prior = await h.call<typeof summary>(
    manager,
    'GET',
    cost + '?to=2001-01-01',
  );
  assert.equal(prior.list[4].totalTokens, null);
  await assert.rejects(
    h.db.query(
      "INSERT INTO trip_card_ai_usage_daily(day,total_tokens) VALUES ('2001-01-03',-1)",
    ),
    /check constraint/,
  );
  // Reject false, incomplete and unavailable reviews without poisoning a retry.
  const original = '4-star hotel, 7-seater MPV, 14 Mar 2027 – 21 Mar 2027';
  const natural = '四星级酒店、七座商务车，2027年3月14日至3月21日';
  await h.db.query('UPDATE whatsapp_messages SET text=$1 WHERE id=$2', [
    original,
    ids[5].id,
  ]);
  let attempt = 0;
  const usage = reviewUsage(
    'deepseek-v4-pro',
    { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    new Date(),
  );
  provider.complete = async (_key, model, system, input, mode) => {
    await delay(1);
    assert.equal(model, config.model);
    const translation = attempt === 0 ? '四星级酒店、八座车' : natural;
    if (mode === 'translation') {
      assert.equal(input, original);
      return {
        finishReason: 'stop',
        content: JSON.stringify({ target: 'zh', translation }),
        usage,
      };
    }
    assert.equal(mode, 'language-review');
    assert.match(system, /目标语言是简体中文/);
    assert.deepEqual(JSON.parse(input), {
      source: original,
      result: translation,
    });
    attempt++;
    if (attempt === 2) throw new Error('offline');
    return {
      finishReason: attempt === 3 ? 'length' : 'stop',
      content: JSON.stringify({
        consistent: attempt !== 1,
        unitsCorrect: true,
        missing: attempt === 1 ? ['7 seats'] : [],
        extra: attempt === 1 ? ['八座'] : [],
      }),
      usage,
    };
  };
  for (let i = 0; i < 3; i++)
    await h.call(owner, 'POST', truncated, {}, 502, 'INTERNAL_SERVER_ERROR');
  assert.equal(
    (await h.call<{ translation: string }>(owner, 'POST', truncated, {}))
      .translation,
    natural,
  );
  assert.equal(attempt, 4);
  assert.equal(
    (await h.call<typeof summary>(manager, 'GET', cost)).list[3].totalTokens,
    3300 + 7 * 15,
  );
  // Messages without numbers also require review in the correct language.
  await h.db.query('UPDATE whatsapp_messages SET text=$1 WHERE id=$2', [
    '你好',
    ids[5].id,
  ]);
  let reviewed = false;
  provider.complete = async (_key, _model, system, input, mode) => {
    await delay(1);
    if (mode === 'translation')
      return {
        finishReason: 'stop',
        content: JSON.stringify({ target: 'en', translation: 'Hello' }),
        usage,
      };
    assert.equal(mode, 'language-review');
    assert.match(system, /目标语言是英语/);
    assert.deepEqual(JSON.parse(input), { source: '你好', result: 'Hello' });
    reviewed = true;
    return { finishReason: 'stop', content: '{}', usage };
  };
  await h.call(owner, 'POST', truncated, {}, 502, 'INTERNAL_SERVER_ERROR');
  assert(reviewed);
  // A model change must bypass the previous empty-draft preview, even on failure.
  await h.call(admin, 'PUT', settings, {
    ...config,
    version: updated.version,
    model: 'deepseek-flash',
  });
  // Simulate a provider outage. Failed calls consume the same quota as successes.
  await h.db.query(
    'UPDATE whatsapp_contacts SET last_inbound_at=now() WHERE id=$1',
    [contact],
  );
  const draft = '请确认两间房和七座车。';
  let reviews = 0;
  provider.complete = async (_key, model, system, input, mode) => {
    await delay(1);
    assert.equal(model, 'deepseek-flash');
    const suggestion =
      reviews === 1
        ? 'Please confirm 3 rooms.'
        : 'Please confirm 2 rooms and a 7-seater.';
    if (mode === 'suggestion') {
      assert.equal((JSON.parse(input) as { draft: string }).draft, draft);
      return {
        finishReason: 'stop',
        content: JSON.stringify({
          mode: 'replace',
          language: 'en',
          suggestion,
          zh: draft,
        }),
        usage,
      };
    }
    assert.equal(mode, 'language-review');
    assert.match(system, /目标语言是英语/);
    assert.deepEqual(JSON.parse(input), { source: draft, result: suggestion });
    reviews++;
    return {
      finishReason: 'stop',
      content: JSON.stringify({
        consistent: reviews === 1,
        unitsCorrect: true,
        missing: reviews === 1 ? [] : ['两间房'],
        extra: reviews === 1 ? [] : ['3 rooms'],
      }),
      usage,
    };
  };
  assert.equal(
    (await h.call<{ mode: string }>(owner, 'POST', suggest, { draft })).mode,
    'replace',
  );
  assert.deepEqual(await h.call(owner, 'POST', suggest, { draft }), {
    mode: 'none',
    suggestion: '',
    zh: '',
  });
  assert.equal(reviews, 2);
  assert.equal(
    (await h.call<typeof summary>(manager, 'GET', cost)).list[2].totalTokens,
    2200 + 4 * 15,
  );
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let failedCalls = 0;
  const attemptedModels = new Set<string>();
  provider.complete = async (_key, model) => {
    attemptedModels.add(model);
    failedCalls++;
    start();
    await released;
    throw new Error('offline');
  };
  const predict = (draft: string, status: 429 | 502) =>
    h.call(
      owner,
      'POST',
      suggest,
      { draft },
      status,
      status === 429 ? 'TOO_MANY_REQUESTS' : 'INTERNAL_SERVER_ERROR',
    );
  const first = predict('pending', 502);
  try {
    await Promise.race([started, first]);
    await predict('', 429);
  } finally {
    release();
    await first;
  }
  await predict('', 502);
  assert.deepEqual([...attemptedModels], ['deepseek-flash']);
  // One empty draft per model counted. Four more contexts exhaust the empty quota.
  for (let i = 2; i <= 6; i++) {
    await h.db.query('UPDATE whatsapp_messages SET text=$1 WHERE id=$2', [
      'New request ' + i,
      ids[20].id,
    ]);
    await predict('', i === 6 ? 429 : 502);
    await predict('', 429);
  }
  assert.equal(failedCalls, 6);
  // Two initial calls + four replacement calls + six failures leave eight slots for typed drafts.
  for (let i = 0; i < 8; i++) await predict('Draft ' + i, 502);
  await predict('Over limit', 429);
  assert.equal(failedCalls, 14);
  console.log('Inbox assistance passed', h.requests, 'HTTP checks');
}
void main()
  .finally(() => h.close())
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
