import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { IsolationHarness } from './business-isolation.harness';

import { Knowledge } from '../src/assistant/knowledge.service';
import { today } from '../src/website/catalog.schema';

const h = new IsolationHarness({}, { aiReview: true, operationAudit: true });
const form = randomUUID(),
  file = randomUUID(),
  part = randomUUID(),
  pending = randomUUID();
const base = '/website/assistant/files/' + file;
type Candidate = {
  id: string;
  state: string;
  version: number;
  config_version: number;
  kind: string;
  result_id: string;
  knowledgeState?: string;
  content: { title: string; body: string; value?: string; conditions?: string };
};

async function seed() {
  const owner = randomUUID(),
    draft = randomUUID();
  await h.db.query(
    `INSERT INTO website_kb_files(id,owner_id,digest,filename,original)
    VALUES($1,$2,'fixture','fixture.txt','data')`,
    [file, owner],
  );
  await h.db.query(
    `INSERT INTO website_kb_parts(id,file_id,ordinal,location,body,warning,state)
    VALUES ($1,$2,1,'1','fixture','','done')`,
    [part, file],
  );
  await h.db.query(
    `INSERT INTO website_kb_entries(id,owner_id,draft,state)
    VALUES($1,$2,'{}','draft')`,
    [draft, owner],
  );
  await h.db.query(
    `WITH s AS (INSERT INTO website_ai_sessions(owner_id,identity_id,scope,title)
      VALUES($1,gen_random_uuid(),'website','legacy') RETURNING *)
      INSERT INTO website_ai_forms(id,session_id,owner_id,identity_id,state,payload)
      SELECT $2,id,owner_id,identity_id,'ready','{"corrections":["D1"]}' FROM s`,
    [owner, form],
  );
  const [config] = await h.db.query<{ version: number }[]>(
    "SELECT version FROM website_config_current WHERE business_unit='website'",
  );
  // A replacement still pending shares the original's timestamp. Converting it
  // to a draft updates its timestamp, leaving the original behind.
  await h.db.query(
    `INSERT INTO website_kb_candidates
    (id,part_id,kind,content,state,config_version,updated_at,result_id) VALUES
    (gen_random_uuid(),$1,'archive','{"title":"旧分类"}','ignored',$4,'2026-01-01',null),
    (gen_random_uuid(),$1,'knowledge','{"title":"高铁耗时"}','ignored',$4,'2026-01-01',null),
    (gen_random_uuid(),$1,'knowledge','{"title":"高铁耗时"}','saved',$4,'2026-01-02',$2),
    (gen_random_uuid(),$1,'resource','{"title":"车站","target":""}','saved',$4,'2026-01-02',gen_random_uuid()),
    (gen_random_uuid(),$1,'question','{"title":"台阶"}','ignored',$4,'2026-01-03',null),
    ($3,$1,'question','{"title":"台阶","value":"50米"}','pending',$4,'2026-01-03',null),
    (gen_random_uuid(),$1,'question','{"title":"人工忽略"}','ignored',$4,'2026-01-04',null)`,
    [part, draft, pending, config.version],
  );
}

async function main() {
  try {
    await h.start({ from: 1796256064000, seed });
    assert.deepEqual(await h.db.runMigrations(), []);
    assert.deepEqual(
      await h.db.query(
        'SELECT state,payload FROM website_ai_forms WHERE id=$1',
        [form],
      ),
      [{ state: 'ready', payload: { corrections: ['D1'] } }],
    );
    assert.deepEqual(
      await h.db.query(
        'SELECT state,body,extraction_started_at FROM website_kb_parts WHERE id=$1',
        [part],
      ),
      [{ state: 'done', body: 'fixture', extraction_started_at: null }],
    );
    await assert.rejects(
      h.db.query("UPDATE website_ai_forms SET state='invalid' WHERE id=$1", [
        form,
      ]),
      { code: '23514' },
    );
    const manager = await h.actor('website', 'BUSINESS_MANAGER');
    const readOnly = await h.actor('website');
    const list = '/website/assistant/files';
    await h.call(readOnly, 'GET', list, undefined, 403, 'AUTH_FORBIDDEN');
    await h.call(
      readOnly,
      'GET',
      base + '/parts',
      undefined,
      403,
      'AUTH_FORBIDDEN',
    );
    for (const action of ['review', 'download']) {
      const username = 'source_' + action;
      const actor = await h.actor(
        'website',
        'COORDINATOR',
        'both',
        undefined,
        username,
      );
      await h.db.query(
        'INSERT INTO identity_access_settings(identity_id,version,settings) VALUES($1,1,$2)',
        [actor.identityId, { ['website:knowledge:' + action]: true }],
      );
      const login = await h.call<{ accessToken: string }>(
        undefined,
        'POST',
        '/auth/login',
        { scope: 'website', username, password: 'isolation-fixture-password' },
      );
      actor.token = login.accessToken;
      await h.page(actor, list, [file]);
      await h.page(actor, base + '/parts', [part]);
      await h.call(
        actor,
        'POST',
        base + '/extract',
        { parts: [part] },
        403,
        'AUTH_FORBIDDEN',
      );
      if (action === 'review')
        await h.call(
          actor,
          'GET',
          base + '/download',
          undefined,
          403,
          'AUTH_FORBIDDEN',
        );
      else
        await h.call(
          actor,
          'POST',
          base + '/decisions',
          {},
          403,
          'AUTH_FORBIDDEN',
        );
    }
    const parts = (filter = '') =>
      h.call<{ total: number; list: { candidates: Candidate[] }[] }>(
        manager,
        'GET',
        base + '/parts' + filter,
      );
    const pastEnd = await parts('?page=2&pageSize=1');
    assert.equal(pastEnd.total, 1);
    assert.deepEqual(pastEnd.list, []);
    const candidates = async () => (await parts()).list[0].candidates;
    const decide = (body: unknown) =>
      h.call(manager, 'POST', base + '/decisions', body, 201);
    const before = await candidates();
    for (const kind of ['archive', 'resource']) {
      const id = randomUUID();
      await h.db.query(
        `INSERT INTO website_kb_candidates(id,part_id,kind,content,config_version) VALUES($1,$2,$3,'{}',$4)`,
        [id, part, kind, before[0].config_version],
      );
      await h.call(
        manager,
        'POST',
        base + '/decisions',
        {
          action: 'draft',
          items: [
            { id, version: 1 },
            { id: pending, version: 1 },
          ],
          content: {
            title: '混选',
            category: '知识',
            source: '文件',
            body: '不应写入',
          },
        },
        400,
        'VALIDATION_ERROR',
      );
      await h.db.query('DELETE FROM website_kb_candidates WHERE id=$1', [id]);
    }
    assert.deepEqual(
      before.map((c) => [c.content.title, c.state]).sort(),
      [
        ['台阶', 'pending'],
        ['高铁耗时', 'drafted'],
        ['车站', 'saved'],
        ['人工忽略', 'ignored'],
      ].sort(),
    );
    assert.equal((await parts('?kind=archive')).total, 0);
    const edit = {
      action: 'replace',
      items: [{ id: pending, version: 1 }],
      values: [
        { kind: 'question', title: '台阶', body: '步行距离', value: '80米' },
      ],
    };
    await decide(edit);
    const edited = await candidates();
    assert.equal(edited.length, 4);
    const current = edited.find((c) => c.id === pending)!;
    assert.equal(current.version, 2);
    assert.equal(current.state, 'pending');
    assert.equal(current.content.value, '80米');
    await h.call(manager, 'POST', base + '/decisions', edit, 409, 'CONFLICT');
    const knowledge = { kind: 'knowledge', title: '台阶', body: '步行距离' };
    await decide({
      action: 'replace',
      items: [{ id: pending, version: 2 }],
      values: [knowledge],
    });
    const changed = (await candidates()).find((c) => c.id === pending)!;
    assert.equal(changed.kind, 'knowledge');
    assert.equal(changed.version, 3);
    assert.equal(changed.state, 'pending');
    await decide({
      action: 'replace',
      items: [{ id: pending, version: 3 }],
      values: [
        { kind: 'question', title: '台阶数量', body: '待核实' },
        { kind: 'question', title: '步行距离', body: '待核实' },
      ],
    });
    const split = await candidates();
    assert.equal(split.length, 5);
    assert(!split.some((c) => c.id === pending));
    const children = split.filter((c) => c.state === 'pending');
    assert.equal(children.length, 2);
    assert(
      children.every(
        (c) => c.config_version === current.config_version && c.version === 1,
      ),
    );
    await h.call(
      manager,
      'POST',
      base + '/decisions',
      { action: 'ignore', items: [{ id: pending, version: 4 }] },
      409,
      'CONFLICT',
    );
    await decide({
      action: 'ignore',
      items: [{ id: children[0].id, version: 1 }],
    });
    await decide({
      action: 'draft',
      items: [{ id: children[1].id, version: 1 }],
      content: {
        title: '步行提示',
        body: '待核实',
        category: '经验',
        source: '测试',
      },
    });
    const final = await candidates();
    assert.equal(final.find((c) => c.id === children[0].id)?.state, 'ignored');
    assert.equal(final.find((c) => c.id === children[1].id)?.state, 'drafted');
    assert.equal(
      final.find((c) => c.content.title === '人工忽略')?.state,
      'ignored',
    );
    const entryId = final.find((c) => c.id === children[1].id)!.result_id;
    const entry = '/website/assistant/entries/' + entryId;
    const linked = async (filter = '') =>
      (await parts(filter)).list
        .flatMap((p) => p.candidates)
        .filter((c) => c.result_id === entryId);
    const check = async (state: string) => {
      const items = await linked('?kind=knowledge');
      assert.equal(items.length, 1);
      assert.equal(items[0].kind, 'knowledge');
      assert.equal(items[0].knowledgeState, state);
      return items[0].content;
    };
    const change = (action: string, version: number) =>
      h.call(
        manager,
        'POST',
        entry + '/' + action,
        { version, reason: '核对' },
        201,
      );
    const reader = {
      id: randomUUID(),
      permissions: ['website:knowledge:list', 'website:knowledge:import'],
    };
    const visible = async () =>
      (await h.get(Knowledge).forCandidates(reader, [entryId])).get(entryId);
    assert.equal((await check('draft')).title, '步行提示');
    assert.equal((await linked('?kind=question')).length, 0);
    assert.equal(await visible(), undefined);
    await change('submit', 1);
    await check('submitted');
    await change('return', 2);
    await check('returned');
    const content = {
      title: '最新步行提示',
      body: '现场核对后已确认',
      category: '经验',
      conditions: '晴天',
      source: '测试',
      parts: [part],
    };
    await h.call(manager, 'PUT', entry, { version: 3, content });
    await change('submit', 4);
    await change('approve', 5);
    await check('approved');
    await change('publish', 6);
    // Two candidates from this source were merged into one entry.
    await h.db.query(
      `INSERT INTO website_kb_candidates(part_id,kind,content,state,config_version,result_id)
      VALUES($1,'knowledge','{"title":"旧建议"}','drafted',$2,$3)`,
      [part, current.config_version, entryId],
    );
    const published = await check('published');
    assert.equal(published.title, content.title);
    assert.equal(published.body, content.body);
    assert.equal(published.conditions, content.conditions);
    assert.equal((await visible())?.content.checkedOn, today());
    await h.db.query(
      "UPDATE website_kb_history SET content=content || jsonb_build_object('validTo','2000-01-01') WHERE entry_id=$1 AND version=7",
      [entryId],
    );
    await check('review');
    assert.equal(await visible(), undefined);
    await h.db.query(
      "UPDATE website_kb_history SET content=content-'validTo' WHERE entry_id=$1 AND version=7",
      [entryId],
    );
    await h.call(manager, 'PUT', entry, {
      version: 7,
      content: { ...content, body: '未发布修订' },
    });
    assert.equal((await check('draft')).body, '未发布修订');
    assert.equal((await visible())?.content.body, content.body);
    await change('disable', 8);
    await check('disabled');
    assert.equal(await visible(), undefined);
    await change('recheck', 9);
    await check('review');
    const [original] = await h.db.query<{ kind: string; body: string }[]>(
      "SELECT kind,content->>'body' AS body FROM website_kb_candidates WHERE id=$1",
      [children[1].id],
    );
    assert.equal(original.kind, 'question');
    assert.equal(original.body, '待核实');
    const hidden = await h.db.query<{ state: string }[]>(
      `SELECT state FROM website_kb_candidates
      WHERE part_id=$1 AND state IN ('split','legacy_ignored') ORDER BY state`,
      [part],
    );
    assert.deepEqual(
      hidden.map((r) => r.state),
      ['legacy_ignored', 'legacy_ignored', 'legacy_ignored', 'split'],
    );
    await h.call(manager, 'DELETE', base, { confirm: true });
    const missing = async () =>
      (
        await h.call<{ list: { id: string; sourceMissing: boolean }[] }>(
          manager,
          'GET',
          '/website/assistant/entries?view=review',
        )
      ).list.find((x) => x.id === entryId)?.sourceMissing;
    assert.equal(await missing(), true);
    const batch = await h.call<{
      completed: number;
      failed: { message: string }[];
    }>(
      manager,
      'POST',
      '/website/assistant/entries/batch-submit',
      { items: [{ id: entryId, version: 10 }] },
      201,
    );
    assert.equal(batch.completed, 0);
    assert.match(batch.failed[0].message, /来源已移除/);
    await h.call(
      manager,
      'POST',
      entry + '/submit',
      { version: 10 },
      409,
      'CONFLICT',
    );
    await h.call(
      manager,
      'PUT',
      entry,
      { version: 10, content: { ...content, parts: [] } },
      400,
      'VALIDATION_ERROR',
    );
    const newFile = randomUUID(),
      newPart = randomUUID();
    await h.db.query(
      "INSERT INTO website_kb_files(id,owner_id,digest,filename,original) VALUES($1,$2,'new','new.txt','file')",
      [newFile, manager.id],
    );
    await h.db.query(
      "INSERT INTO website_kb_parts(id,file_id,ordinal,location,body,warning,state) VALUES ($1,$2,1,'1','updated','','new')",
      [newPart, newFile],
    );
    await h.call(manager, 'PUT', entry, {
      version: 10,
      content: { ...content, source: 'new.txt', parts: [newPart] },
    });
    // Saving a replacement source returns the entry to the owner's drafts.
    assert.equal(await missing(), undefined);
    await change('submit', 11);
    assert.equal(await missing(), false);
    await change('approve', 12);
    await change('publish', 13);
    await h.call(manager, 'DELETE', '/website/assistant/files/' + newFile, {
      confirm: true,
    });
    assert.equal(await missing(), true);
    await h.call(
      manager,
      'POST',
      entry + '/submit',
      { version: 15 },
      409,
      'CONFLICT',
    );
    console.log(
      'Knowledge candidate upgrade and review passed',
      h.requests,
      'HTTP checks',
    );
  } finally {
    await h.close();
  }
}
void main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
