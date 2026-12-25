import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { IsolationHarness } from './business-isolation.harness';

const h = new IsolationHarness({}, { aiReview: true, operationAudit: true });
const file = randomUUID(),
  part = randomUUID(),
  pending = randomUUID();
const base = '/website/assistant/files/' + file;
type Candidate = {
  id: string;
  state: string;
  version: number;
  config_version: number;
  kind: string;
  content: { title: string; value?: string };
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
    const manager = await h.actor('website', 'BUSINESS_MANAGER');
    const parts = (filter = '') =>
      h.call<{ total: number; list: { candidates: Candidate[] }[] }>(
        manager,
        'GET',
        base + '/parts' + filter,
      );
    const candidates = async () => (await parts()).list[0].candidates;
    const decide = (body: unknown) =>
      h.call(manager, 'POST', base + '/decisions', body, 201);
    const before = await candidates();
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
    const hidden = await h.db.query<{ state: string }[]>(
      `SELECT state FROM website_kb_candidates
      WHERE part_id=$1 AND state IN ('split','legacy_ignored') ORDER BY state`,
      [part],
    );
    assert.deepEqual(
      hidden.map((r) => r.state),
      ['legacy_ignored', 'legacy_ignored', 'legacy_ignored', 'split'],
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
