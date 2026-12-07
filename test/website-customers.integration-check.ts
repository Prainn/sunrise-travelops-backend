import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Actor, IsolationHarness } from './business-isolation.harness';

const h = new IsolationHarness({}, { customers: true });
const base = '/website/customers';
interface Profile {
  id: string;
  name: string;
  preferences: string;
  tourCount: number;
  lastBookedAt: string | null;
  lastDepartureDate: string | null;
  lastContactAt: string | null;
  lastFollowerName: string | null;
  version: number;
  canEdit: boolean;
  sources: { channel: string; id: string | null; canOpen: boolean }[];
}
const list = (u: Actor, keyword = '') =>
  h.call<{ list: Profile[]; total: number }>(
    u,
    'GET',
    base + '?keyword=' + encodeURIComponent(keyword),
  );
async function main() {
  const old = randomUUID();
  const country = randomUUID();
  async function booking(
    actor: string,
    unit: string,
    status: string,
    ledger: string | null = null,
  ) {
    const id = randomUUID();
    await h.db.query(
      `INSERT INTO tours(id,tour_no,source_module,business_unit,contact_name,days,start_date,pickup_at,drop_at,occupy_from,occupy_to,country_item_id,country_code,country_name,creator_id,creator_tour_code,creator_sequence,collect_coordinator_id,collect_coordinator_name,operator_id,operator_name,adults,children,leaders,schedule_mode,itinerary_summary,status,direct_ledger_id)
      VALUES($1,$1::uuid::text,'manual',$2,'Alex',1,'2030-01-01','2030-01-01','2030-01-01','2030-01-01','2030-01-01',$3,'MYS','马来西亚',$4,'TEST',1,$4,'Old',$4,'Old',1,0,0,'manual','fixture',$5,$6)`,
      [id, unit, country, actor, status, ledger],
    );
    return id;
  }
  let first = '';
  await h.start({
    from: 1796256039000,
    seed: async () => {
      await h.db.query(
        "INSERT INTO users(id,username,nickname,english_name,password_hash) VALUES($1,'older','旧','Old','fixture')",
        [old],
      );
      await h.db.query(
        "INSERT INTO system_business_dictionary_items(id,type_id,code,name,english_name) SELECT $1,id,'MYS','马来西亚','Malaysia' FROM system_business_dictionary_types WHERE code='country-region'",
        [country],
      );
      first = await booking(old, 'website', 'active');
      await booking(old, 'website', 'cancelled');
      await booking(old, 'linxi', 'active');
    },
  });
  assert.equal((await h.db.runMigrations()).length, 0);
  const manager = await h.actor('website', 'BUSINESS_MANAGER'),
    owner = await h.actor('website'),
    other = await h.actor('website'),
    linxi = await h.actor('linxi');
  const historical = await list(manager);
  assert.equal(historical.total, 1);
  const id = historical.list[0].id;
  assert.equal(historical.list[0].tourCount, 1);
  assert.equal((await list(other)).total, 0);
  await h.call(linxi, 'GET', base, undefined, 403, 'AUTH_FORBIDDEN');
  await h.db.query(
    'UPDATE tours SET collect_coordinator_id=$2,operator_id=$2 WHERE id=$1',
    [first, owner.id],
  );
  const [thread] = await h.db.query<{ id: string }[]>(
    "INSERT INTO mail_threads(mailbox,subject,customer_email,has_inbound,last_at,owner_id) VALUES('test','s','alex@example.test',true,now(),$1) RETURNING id",
    [owner.id],
  );
  const [msg] = await h.db.query<{ id: string }[]>(
    `INSERT INTO mail_messages(thread_id,direction,state,subject,sender) VALUES($1,'inbound','received','s','{"email":"alex@example.test"}') RETURNING id`,
    [thread.id],
  );
  const put = async (
    u: Actor,
    path: string,
    data: object,
    status = 200,
    code = 'SUCCESS',
  ) => h.call<{ version: number }>(u, 'PUT', path, data, status, code);
  const mailPath = base + '/' + id + '/sources/mail/' + msg.id;
  await put(other, mailPath, { included: true, version: 1 }, 404, 'NOT_FOUND');
  await put(owner, mailPath, { included: true, version: 1 });
  await put(owner, mailPath, { included: true, version: 2 });
  await h.db.query(
    `INSERT INTO mail_messages(thread_id,direction,state,subject,sender,actor_id,original_id,occurred_at)
    VALUES($1,'outbound','sent','s','{}',$2,$3,'2026-01-02'),($1,'outbound','failed','s','{}',$2,$3,'2026-09-02')`,
    [thread.id, owner.id, msg.id],
  );
  async function ledgerForEmail(actor: Actor, email = 'ALEX@example.test') {
    const i = await h.call(
      actor,
      'POST',
      '/website/inquiries',
      {
        countryItemId: country,
        customerName: 'Alex',
        plannedDays: 1,
        requirements: 'fixture',
        contactChannel: 'Email',
        contactInfo: email,
      },
      201,
    );
    const [l] = await h.db.query<{ id: string }[]>(
      `INSERT INTO direct_ledgers(business_unit,received_date,source,creator_id,creator_name,operator_id,operator_name,receiving_account_name,updated_by,website_inquiry_id)
      VALUES('website',CURRENT_DATE,'Email',$1,'接待',$1,'操作','独立站',$1,$2) RETURNING id`,
      [actor.id, i.id],
    );
    return l.id;
  }
  const next = await booking(
    other.id,
    'website',
    'active',
    await ledgerForEmail(other),
  );
  const prior = (await list(owner)).list[0];
  assert.equal(prior.canEdit, false);
  assert.equal(prior.tourCount, 2);
  assert.equal(prior.lastContactAt?.slice(0, 10), '2026-01-02');
  assert(prior.lastFollowerName);
  const current = (await list(other)).list[0];
  assert.equal(current.canEdit, true);
  assert.equal(current.sources[0].canOpen, false);
  assert.equal(current.sources[0].id, null);
  await put(
    owner,
    base + '/' + id,
    { name: 'Alex', preferences: 'x', version: 2 },
    403,
    'AUTH_FORBIDDEN',
  );
  await put(other, base + '/' + id, {
    name: 'Alex',
    preferences: '双床',
    version: 2,
  });
  await put(
    other,
    base + '/' + id,
    { name: 'Alex', preferences: '旧版本', version: 2 },
    409,
    'CONFLICT',
  );
  const [account] = await h.db.query<{ id: string }[]>(
    "INSERT INTO whatsapp_accounts(space_id,waba_id,phone) VALUES('s','w','00') RETURNING id",
  );
  const [contact] = await h.db.query<{ id: string }[]>(
    'INSERT INTO whatsapp_contacts(account_id) VALUES($1) RETURNING id',
    [account.id],
  );
  const [chat] = await h.db.query<{ id: string }[]>(
    'INSERT INTO whatsapp_conversations(account_id,contact_id,owner_id) VALUES($1,$2,$3) RETURNING id',
    [account.id, contact.id, other.id],
  );
  const waPath = base + '/' + id + '/sources/whatsapp/' + chat.id;
  await put(other, waPath, { included: true, version: 3 });
  await h.db.query(
    `INSERT INTO whatsapp_messages(account_id,conversation_id,direction,source,kind,status,actor_id,occurred_at)
    VALUES($1,$2,'outbound','system','text','delivered',$3,'2026-02-02'),($1,$2,'inbound','customer','text','received',NULL,'2026-12-01')`,
    [account.id, chat.id, other.id],
  );
  const both = (await list(manager)).list[0];
  assert.equal(both.sources.length, 2);
  assert.equal(both.lastContactAt?.slice(0, 10), '2026-02-02');
  assert.notEqual(both.lastFollowerName, prior.lastFollowerName);
  await put(other, waPath, { included: false, version: 4 });
  await h.db.query("UPDATE tours SET status='cancelled' WHERE id=ANY($1)", [
    [first, next],
  ]);
  const zero = (await list(manager)).list[0];
  assert.deepEqual(
    [
      zero.tourCount,
      zero.lastBookedAt,
      zero.lastDepartureDate,
      zero.preferences,
    ],
    [0, null, null, '双床'],
  );
  const payload = {
    sourceModule: 'manual',
    manualSource: {
      businessUnit: 'website',
      countryItemId: country,
      collectCoordinatorId: other.id,
      contactName: 'Alex',
      itinerarySummary: '复购',
      startDate: '2031-01-03',
      days: 1,
    },
    operatorId: other.id,
    adults: 1,
    children: 0,
    leaders: 0,
    shopping: false,
    guideServices: [],
    scheduleMode: 'manual',
    pickupAt: '2031-01-03 08:00',
    dropAt: '2031-01-03 18:00',
  };
  await h.call(other, 'POST', '/tours', { ...payload, customerId: id }, 201);
  await h.call(other, 'POST', '/tours', { ...payload, newCustomer: true }, 201);
  const again = await list(manager, 'Alex');
  assert.equal(again.total, 2);
  assert.equal(
    again.list.find((p) => p.id === id)?.lastDepartureDate,
    '2031-01-03',
  );
  const raceEmail = 'repeat@example.test';
  const l1 = await ledgerForEmail(other, raceEmail);
  const l2 = await ledgerForEmail(other, raceEmail);
  const [thread2] = await h.db.query<{ id: string }[]>(
    `INSERT INTO mail_threads(mailbox,subject,customer_email,has_inbound,last_at,owner_id,inquiry_id)
    SELECT 'test','repeat',$2,true,now(),$3,website_inquiry_id FROM direct_ledgers WHERE id=$1 RETURNING id`,
    [l1, raceEmail, other.id],
  );
  const [original] = await h.db.query<{ id: string }[]>(
    `INSERT INTO mail_messages(thread_id,direction,state,subject,sender) VALUES($1,'inbound','received','source',jsonb_build_object('email',$2::text)) RETURNING id`,
    [thread2.id, raceEmail],
  );
  await h.db.query('UPDATE mail_threads SET source_message_id=$2 WHERE id=$1', [
    thread2.id,
    original.id,
  ]);
  await h.db.query(
    'UPDATE whatsapp_conversations SET inquiry_id=(SELECT website_inquiry_id FROM direct_ledgers WHERE id=$2) WHERE id=$1',
    [chat.id, l1],
  );
  const [one, two] = await Promise.all([
    booking(other.id, 'website', 'active', l1),
    booking(other.id, 'website', 'active', l2),
  ]);
  const ids = await h.db.query<{ website_customer_id: string }[]>(
    'SELECT website_customer_id FROM tours WHERE id=ANY($1)',
    [[one, two]],
  );
  assert.equal(ids[0].website_customer_id, ids[1].website_customer_id);
  const matched = (await list(manager)).list.find(
    (p) => p.id === ids[0].website_customer_id,
  )!;
  assert.equal(matched.tourCount, 2);
  assert.deepEqual(
    matched.sources.map((s) => s.id).sort(),
    [original.id, chat.id].sort(),
  );
  // A thread linked after inquiry creation has no original message selected.
  await h.db.query(
    'UPDATE mail_threads SET source_message_id=NULL WHERE id=$1',
    [thread2.id],
  );
  await h.db.query(
    `INSERT INTO mail_messages(thread_id,direction,state,subject,sender,occurred_at)
    VALUES($1,'inbound','received','follow up','{}',now()+interval '1 day')`,
    [thread2.id],
  );
  const later = (await list(manager)).list.find((p) => p.id === matched.id)!;
  assert(later.sources.some((source) => source.id === original.id));
  const shared = await ledgerForEmail(other, raceEmail);
  const ledgerTour = {
    countryItemId: country,
    startDate: '2031-01-03',
    days: 1,
    itinerarySummary: '预订',
    contactName: 'Different booking contact',
    adults: 1,
    children: 0,
    leaders: 0,
    shopping: false,
    guideServices: [],
    scheduleMode: 'manual',
    pickupAt: '2031-01-03 08:00',
    dropAt: '2031-01-03 18:00',
  };
  const convert = '/ledgers/direct/' + shared + '/convert';
  await h.call(
    other,
    'POST',
    convert,
    { version: 1, tour: ledgerTour },
    409,
    'CONFLICT',
  );
  await h.call(other, 'POST', convert, {
    version: 1,
    tour: { ...ledgerTour, newCustomer: true },
  });
  assert.equal((await list(manager, 'Different booking contact')).total, 1);
  console.log(
    'Website customer migration, membership, source visibility, replies, cancellation, version and explicit booking checks passed.',
  );
}
main()
  .finally(() => h.close())
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
