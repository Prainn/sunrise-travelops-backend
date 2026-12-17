import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Actor, IsolationHarness } from './business-isolation.harness';

const h = new IsolationHarness({}, { mail: true });
async function ledger(owner: string) {
  const [l] = await h.db.query<{ id: string; order_no: string }[]>(
    `INSERT INTO direct_ledgers(business_unit,received_date,source,creator_id,creator_name,operator_id,operator_name,receiving_account_name,updated_by,reviewed_at,reviewed_by)
  VALUES('website',CURRENT_DATE,'手工',$1,'接待',$1,'操作','独立站',$1,now(),$1) RETURNING id,order_no`,
    [owner],
  );
  return l;
}
async function main() {
  const historicOwner = randomUUID();
  let historic: string = '';
  await h.start({
    from: 1796256037000,
    seed: async () => {
      await h.db.query(
        "INSERT INTO users(id,username,nickname,english_name,password_hash) VALUES($1,'historical_owner','旧','Old','isolated')",
        [historicOwner],
      );
      historic = (await ledger(historicOwner)).id;
    },
  });
  assert.equal((await h.db.runMigrations()).length, 0);
  assert.deepEqual(
    await h.db.query(
      'SELECT website_inquiry_id FROM direct_ledgers WHERE id=$1',
      [historic],
    ),
    [{ website_inquiry_id: null }],
  );
  const owner = await h.actor('website'),
    other = await h.actor('website'),
    manager = await h.actor('website', 'BUSINESS_MANAGER');
  const [country] = await h.db.query<{ id: string }[]>(
    "INSERT INTO system_business_dictionary_items(type_id,code,name,english_name) SELECT id,'LINK','隔离','Link' FROM system_business_dictionary_types WHERE code='country-region' RETURNING id",
  );
  const inquiry = (actor: Actor, name: string) =>
    h.call(
      actor,
      'POST',
      '/website/inquiries',
      {
        countryItemId: country.id,
        customerName: name,
        plannedDays: 2,
        requirements: '保持原始需求',
      },
      201,
    );
  const i = await inquiry(owner, '客户甲'),
    foreignI = await inquiry(other, '客户乙'),
    another = await inquiry(owner, '客户丙');
  const l = await ledger(owner.id),
    foreignL = await ledger(other.id);
  const [account] = await h.db.query<{ id: string }[]>(
    "INSERT INTO whatsapp_accounts(space_id,waba_id,phone) VALUES('space','waba','0000') RETURNING id",
  );
  async function whatsapp() {
    const [contact] = await h.db.query<{ id: string }[]>(
      "INSERT INTO whatsapp_contacts(account_id,name) VALUES($1,'联络') RETURNING id",
      [account.id],
    );
    const [c] = await h.db.query<{ id: string }[]>(
      'INSERT INTO whatsapp_conversations(account_id,contact_id,owner_id) VALUES($1,$2,$3) RETURNING id',
      [account.id, contact.id, owner.id],
    );
    return '/whatsapp/conversations/' + c.id;
  }
  const wa = await whatsapp(),
    second = await whatsapp();
  const [thread] = await h.db.query<{ id: string }[]>(
    "INSERT INTO mail_threads(mailbox,subject,customer_email,has_inbound,last_at,owner_id) VALUES('biz@lynxtour.cn','会话','x@example.test',true,now(),$1) RETURNING id",
    [owner.id],
  );
  await h.db.query(
    `INSERT INTO mail_messages(thread_id,direction,state,subject,sender,body) VALUES($1,'inbound','received','问询','{"email":"x@example.test"}','原文')`,
    [thread.id],
  );
  const mail = '/mail/threads/' + thread.id;
  const get = (actor: Actor, base: string, kind: string, keyword = '') =>
    h.call<{
      total: number;
      list: { id: string; ownerName: string; disabledReason: string | null }[];
    }>(
      actor,
      'GET',
      base +
        '/business-links/candidates?kind=' +
        kind +
        '&keyword=' +
        encodeURIComponent(keyword),
    );
  const link = (
    actor: Actor,
    base: string,
    inquiryId: string,
    ledgerId: string | null,
    version = 1,
    confirmAssignmentLock = true,
    status = 200,
    code = 'SUCCESS',
  ) =>
    h.call<{ changed: boolean; ledgerId: string | null }>(
      actor,
      'PUT',
      base + '/business-links',
      {
        inquiryId,
        ...(ledgerId ? { ledgerId } : {}),
        version,
        confirmAssignmentLock,
      },
      status,
      code,
    );
  await h.db.query("UPDATE users SET nickname='当前负责人' WHERE id=$1", [
    owner.id,
  ]);
  for (const base of [wa, mail]) {
    assert.equal(
      (await get(owner, base, 'ledger', l.order_no)).list[0].ownerName,
      '当前负责人',
    );
    assert.equal(
      (await get(owner, base, 'inquiry', '客户甲')).list[0].ownerName,
      '当前负责人',
    );
    assert.equal((await get(owner, base, 'inquiry', '客户乙')).total, 0);
    assert.equal(
      (await get(owner, base, 'ledger', foreignL.order_no)).total,
      0,
    );
    assert(
      (await get(manager, base, 'inquiry', '客户乙')).list[0].disabledReason,
    );
    assert(
      (await get(manager, base, 'ledger', foreignL.order_no)).list[0]
        .disabledReason,
    );
    assert.equal(
      (await get(manager, base, 'inquiry', '客户甲')).list[0].disabledReason,
      null,
    );
    await link(owner, base, foreignI.id, null, 1, true, 404, 'NOT_FOUND');
    await link(owner, base, i.id, foreignL.id, 1, true, 404, 'NOT_FOUND');
    await link(manager, base, foreignI.id, null, 1, true, 409, 'CONFLICT');
    await h.call(
      other,
      'GET',
      base + '/business-links/candidates?kind=inquiry',
      undefined,
      404,
      'NOT_FOUND',
    );
  }
  assert((await link(owner, wa, i.id, null)).changed);
  await link(owner, second, i.id, null, 1, true, 409, 'CONFLICT');
  await link(owner, mail, i.id, l.id, 1, false, 409, 'CONFLICT');
  assert.equal(
    (
      await h.db.query<{ inquiry_id: string | null }[]>(
        'SELECT inquiry_id FROM mail_threads WHERE id=$1',
        [thread.id],
      )
    )[0].inquiry_id,
    null,
  );
  const before = (
    await h.db.query<{ data: object }[]>(
      "SELECT to_jsonb(l)-ARRAY['version','website_inquiry_id','updated_at','updated_by'] AS data FROM direct_ledgers l WHERE id=$1",
      [l.id],
    )
  )[0].data;
  const responses = await Promise.all([
    link(manager, mail, i.id, l.id),
    link(owner, mail, i.id, l.id),
  ]);
  assert.deepEqual(responses.map((r) => r.changed).sort(), [false, true]);
  assert.deepEqual(
    (
      await h.db.query<{ data: object }[]>(
        "SELECT to_jsonb(l)-ARRAY['version','website_inquiry_id','updated_at','updated_by'] AS data FROM direct_ledgers l WHERE id=$1",
        [l.id],
      )
    )[0].data,
    before,
  );
  assert.equal((await link(owner, wa, i.id, l.id)).changed, false);
  await link(owner, mail, another.id, l.id, 1, true, 409, 'CONFLICT');
  assert.equal(
    (
      await h.db.query<{ count: number }[]>(
        "SELECT count(*)::int AS count FROM website_logs WHERE inquiry_id=$1 AND metadata ? 'conversationId'",
        [i.id],
      )
    )[0].count,
    2,
  );
  assert.equal(
    (
      await h.db.query<{ assignment_locked: boolean }[]>(
        'SELECT assignment_locked FROM mail_threads WHERE id=$1',
        [thread.id],
      )
    )[0].assignment_locked,
    true,
  );
  assert(
    (
      await h.db.query<{ locked: boolean }[]>(
        'SELECT assignment_locked_at IS NOT NULL AS locked FROM whatsapp_conversations WHERE inquiry_id=$1',
        [i.id],
      )
    )[0].locked,
  );
  await assert.rejects(
    h.db.query(
      'UPDATE direct_ledgers SET website_inquiry_id=NULL WHERE id=$1',
      [l.id],
    ),
    /Linked inquiry cannot be changed/,
  );
  // Starting from an already paired ledger links just the channel.
  const l2 = await ledger(owner.id);
  await h.db.query(
    'UPDATE direct_ledgers SET website_inquiry_id=$2 WHERE id=$1',
    [l2.id, another.id],
  );
  await link(owner, second, another.id, null, 1, true, 409, 'CONFLICT');
  const linked = await link(owner, second, another.id, l2.id);
  assert(linked.changed && linked.ledgerId === l2.id);
  const details = await h.call<{
    ledger: { id: string };
    capabilities: {
      canAssign: boolean;
      assignmentBlockedReason: string | null;
    };
  }>(manager, 'GET', second);
  assert.equal(details.ledger.id, l2.id);
  assert.equal(details.capabilities.canAssign, false);
  assert.equal(details.capabilities.assignmentBlockedReason, 'locked');
  console.log('Business link requests verified:', h.requests);
}
void main()
  .finally(() => h.close())
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
