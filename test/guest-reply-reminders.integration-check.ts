import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  FeishuService,
  FeishuSendException,
} from '../src/feishu/feishu.service';
import { formatFeishuTestReminder } from '../src/feishu/test-reminder';
import { MailNotificationsService } from '../src/mail/mail-notifications.service';
import { MailSync } from '../src/mail/mail.sync';
import { MAILBOX } from '../src/mail/mail.types';
import { GuestReplyRemindersService } from '../src/notifications/guest-reply-reminders.service';
import {
  guestWaits,
  GuestReplyType,
} from '../src/notifications/guest-reply-waits';
import { NotificationDigestsService } from '../src/notifications/notification-digests.service';
import { WhatsappNotificationsService } from '../src/whatsapp/whatsapp-notifications.service';
import type { NotificationRecord } from '../src/notifications/notification-records';
import { IsolationHarness } from './business-isolation.harness';

const h = new IsolationHarness(
  { FEISHU_WEB_BASE_URL: 'https://example.test' },
  { mail: true },
);
const db = h.db;
const ago = (hours: number) => new Date(Date.now() - hours * 3600000);
async function thread(owner: string | null, inquiry: string | null = null) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO mail_threads(id,mailbox,subject,customer_email,customer_name,has_inbound,last_at,owner_id,inquiry_id)
    VALUES($1,$2,'Trip','guest@example.test','Taylor',true,now(),$3,$4)`,
    [id, MAILBOX, owner, inquiry],
  );
  await db.query(
    'INSERT INTO mail_thread_keys(mailbox,internet_id,thread_id) VALUES($1,$2,$3)',
    [MAILBOX, id, id],
  );
  return id;
}
async function mail(
  threadId: string,
  hours: number,
  inbound = false,
  automated = false,
) {
  const id = randomUUID();
  await db.transaction((m) =>
    h.get(MailSync).ingest(
      m,
      {
        providerId: id,
        internetId: id,
        refs: [threadId],
        subject: 'Trip',
        sender: { email: inbound ? 'guest@example.test' : MAILBOX },
        recipients: [{ email: inbound ? MAILBOX : 'guest@example.test' }],
        cc: [],
        replyTo: [],
        body: '',
        occurredAt: ago(hours),
        isRead: false,
        attachments: [],
        automated,
      },
      inbound,
    ),
  );
  const [row] = await db.query<{ id: string }[]>(
    'SELECT id FROM mail_messages WHERE provider_id=$1',
    [id],
  );
  return row.id;
}
async function main() {
  await h.start({
    from: 1796256048000,
    seed: async () => {
      const id = await thread(null);
      await db.query(
        `INSERT INTO mail_messages(thread_id,state,direction,subject,sender,occurred_at)
      VALUES($1,'sent','outbound','Old','{}',now()-interval '10 days')`,
        [id],
      );
    },
  });
  assert.equal((await db.runMigrations()).length, 0);
  const worker = h.get(GuestReplyRemindersService);
  const digest = h.get(NotificationDigestsService);
  for (const service of [
    worker,
    digest,
    h.get(MailNotificationsService),
    h.get(WhatsappNotificationsService),
  ])
    await service.onModuleDestroy();
  const sender = h.get(FeishuService);
  const sends: { id: string; text: string; uuid: string }[] = [];
  Object.defineProperty(sender, 'configured', { get: () => true });
  let failure: Error | undefined;
  sender.sendText = (id, text, uuid) => {
    sends.push({ id, text, uuid });
    return failure
      ? Promise.reject(failure)
      : Promise.resolve({ messageId: uuid });
  };
  const root = await h.actor('headquarters', 'ROOT', null, undefined, 'mango');
  const a = await h.actor('website'),
    b = await h.actor('website');
  for (const [id, open] of [
    [a.id, 'ou_a'],
    [b.id, 'ou_b'],
    [(await h.actor('website', 'BUSINESS_MANAGER')).id, 'ou_manager'],
    [(await h.actor('website', 'BUSINESS_MANAGER')).id, 'ou_manager'],
  ])
    await db.query('UPDATE users SET feishu_open_id=$2 WHERE id=$1', [
      id,
      open,
    ]);
  const configure = async (
    type: GuestReplyType,
    enabled: boolean,
    quiet = false,
  ) => {
    const [s] = await db.query<{ version: number }[]>(
      'SELECT version FROM feishu_notification_settings WHERE type=$1',
      [type],
    );
    const time = (hours: number) =>
      ago(-8 - hours)
        .toISOString()
        .slice(11, 16);
    await h.call(root, 'PUT', '/system/notifications/' + type, {
      enabled,
      version: s.version,
      sendWindow: quiet ? { start: time(2), end: time(3) } : null,
    });
  };
  const release = async () => {
    await db.query(
      "UPDATE feishu_notification_digests SET claimed_at=now()-interval '5 seconds'",
    );
    await digest.drain();
  };
  await mail(await thread(null), 100);
  assert.equal(
    (await db.query<unknown[]>('SELECT * FROM guest_reply_waits')).length,
    0,
  );
  await db.query(
    "UPDATE feishu_notification_settings SET last_disabled_at=now()-interval '1 month' WHERE type IN ('mail_no_reply','whatsapp_no_reply')",
  );
  const [country] = await db.query<{ id: string }[]>(
    "SELECT id FROM system_business_dictionary_items WHERE code='UNKNOWN' LIMIT 1",
  );
  const inquiry = await h.call<{ id: string }>(
    a,
    'POST',
    '/website/inquiries',
    {
      countryItemId: country.id,
      customerName: 'Taylor',
      plannedDays: 1,
      requirements: 'test',
    },
    201,
  );
  const linked = await thread(a.id, inquiry.id);
  const account = randomUUID(),
    contact = randomUUID(),
    chat = randomUUID();
  await db.query(
    "INSERT INTO whatsapp_accounts VALUES($1,'test','test','12345','website')",
    [account],
  );
  await db.query(
    "INSERT INTO whatsapp_contacts(id,account_id,name) VALUES($1,$2,'Taylor')",
    [contact, account],
  );
  await db.query(
    'INSERT INTO whatsapp_conversations(id,account_id,contact_id,inquiry_id,owner_id) VALUES($1,$2,$3,$4,$5)',
    [chat, account, contact, inquiry.id, a.id],
  );
  const wa = async (
    hours: number,
    kind = 'text',
    inbound = false,
    status = 'sent',
  ) => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO whatsapp_messages(id,account_id,conversation_id,direction,source,kind,status,occurred_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        id,
        account,
        chat,
        inbound ? 'inbound' : 'outbound',
        inbound ? 'customer' : 'mobile',
        kind,
        inbound ? 'received' : status,
        ago(hours),
      ],
    );
    return id;
  };
  // An accepted send has no timer. Its first successful status uses the provider's time.
  const system = await wa(160, 'text', false, 'accepted');
  assert.equal(
    (
      await db.query<unknown[]>(
        'SELECT 1 FROM guest_reply_waits WHERE outbound_id=$1',
        [system],
      )
    ).length,
    0,
  );
  const confirmed = ago(155);
  await db.query(
    "UPDATE whatsapp_messages SET source='system',status='sent',confirmed_sent_at=$2 WHERE id=$1",
    [system, confirmed],
  );
  await db.query(
    "UPDATE whatsapp_messages SET status='delivered' WHERE id=$1",
    [system],
  );
  const [timing] = await db.query<{ sent_at: Date; due_at: Date }[]>(
    'SELECT sent_at,due_at FROM guest_reply_waits WHERE outbound_id=$1',
    [system],
  );
  assert.equal(timing.sent_at.getTime(), confirmed.getTime());
  assert.equal(timing.due_at.getTime() - confirmed.getTime(), 72 * 3600000);
  await mail(linked, 130);
  await wa(120);
  await mail(linked, 119, true);
  await worker.drain();
  assert.equal(sends.length, 0);
  await mail(linked, 115);
  await wa(114, 'audio', true);
  await worker.drain();
  assert.equal(sends.length, 0);
  await mail(linked, 110);
  const sent = await wa(105);
  await wa(104, 'reaction', true);
  await wa(103, 'text', false, 'unknown');
  await wa(102, 'text', false, 'failed');
  await mail(linked, 101, true, true);
  await db.query("UPDATE whatsapp_messages SET status='read' WHERE id=$1", [
    sent,
  ]);
  await db.transaction(async (m) => {
    await m.query(
      'UPDATE guest_reply_waits SET due_at=now() WHERE outbound_id=$1',
      [sent],
    );
    assert.equal((await guestWaits(m, [sent]))[0].reason, 'NOT_DUE');
    await m.query(
      "UPDATE guest_reply_waits SET due_at=sent_at+interval '72 hours' WHERE outbound_id=$1",
      [sent],
    );
  });
  await db.query('UPDATE whatsapp_conversations SET owner_id=$2 WHERE id=$1', [
    chat,
    b.id,
  ]);
  await Promise.all([worker.drain(), worker.drain()]);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].id, 'ou_b');
  assert.match(
    sends[0].text,
    /WhatsApp客人未回复.*Taylor.*北京时间.*105 小时.*conversationId=/s,
  );
  assert(sends[0].text.includes(chat));
  await worker.drain();
  const follow = await mail(linked, 100);
  await db.query(
    "UPDATE mail_messages SET state='sent',occurred_at=occurred_at WHERE id=$1",
    [follow],
  );
  await worker.drain();
  assert.equal(sends.length, 2);
  assert.equal(sends[1].id, 'ou_a');
  assert.match(sends[1].text, /邮件客人未回复.*Trip.*北京时间.*100 小时/s);
  assert(sends[1].text.includes(follow));
  await mail(await thread(null), 94);
  await worker.drain();
  assert.deepEqual(
    sends.map((s) => s.id),
    ['ou_b', 'ou_a', 'ou_manager'],
  );

  await configure('mail_no_reply', true, true);
  await mail(linked, 93);
  const other = await thread(a.id);
  await mail(other, 92);
  await worker.drain();
  assert.equal(sends.length, 3);
  await wa(90, 'document', true);
  await db.query('UPDATE mail_threads SET owner_id=$2 WHERE id=$1', [
    other,
    b.id,
  ]);
  await configure('mail_no_reply', true);
  await release();
  await release();
  assert.equal(sends.length, 4);
  assert.equal(sends[3].id, 'ou_b');
  assert.match(sends[3].text, /业务通知汇总.*邮件客人未回复 1 个/s);

  await wa(88);
  await db.query(
    "UPDATE whatsapp_conversations SET state='closed' WHERE id=$1",
    [chat],
  );
  await db.query("UPDATE whatsapp_conversations SET state='open' WHERE id=$1", [
    chat,
  ]);
  const archived = await thread(a.id);
  await mail(archived, 85);
  await db.query('UPDATE mail_threads SET archived=true WHERE id=$1', [
    archived,
  ]);
  await db.query('UPDATE mail_threads SET archived=false WHERE id=$1', [
    archived,
  ]);
  const deleted = await mail(await thread(a.id), 84);
  await db.query('UPDATE mail_messages SET deleted_at=now() WHERE id=$1', [
    deleted,
  ]);
  await worker.drain();
  assert.equal(sends.length, 4);
  const access = '/system/identity-access/' + a.identityId;
  const permissions = await h.call<{
    version: number;
    notifications: { key: string }[];
  }>(root, 'GET', access);
  for (const type of ['mail_no_reply', 'whatsapp_no_reply'] as const) {
    assert(
      permissions.notifications.some((n) => n.key === 'notification:' + type),
    );
    assert.match(formatFeishuTestReminder(type), /模拟提醒.*72 小时/s);
  }
  await h.call(root, 'PUT', access, {
    version: permissions.version,
    settings: { 'notification:mail_no_reply': false },
  });
  const blocked = await mail(await thread(a.id), 80);
  await worker.drain();
  const [skip] = await db.query<{ error_code: string }[]>(
    'SELECT error_code FROM guest_reply_waits WHERE outbound_id=$1',
    [blocked],
  );
  assert.equal(skip.error_code, 'NOTIFICATION_FORBIDDEN');
  // A more recent send inside 72 hours blocks an older due send.
  const rolling = await thread(b.id);
  await mail(rolling, 83);
  await mail(rolling, 12);
  const unbound = await h.actor('website');
  const skipped = await mail(await thread(unbound.id), 81);
  await worker.drain();
  assert.equal(sends.length, 4);
  const [noBinding] = await db.query<{ error_code: string }[]>(
    'SELECT error_code FROM guest_reply_waits WHERE outbound_id=$1',
    [skipped],
  );
  assert.equal(noBinding.error_code, 'FEISHU_NOT_BOUND');
  await mail(await thread(b.id), 79);
  await configure('mail_no_reply', false);
  await configure('mail_no_reply', true);
  await wa(75);
  failure = new FeishuSendException(false);
  await worker.drain();
  assert.equal(sends.length, 5);
  assert.equal(sends[4].id, 'ou_b');
  failure = new FeishuSendException(true);
  await db.query(
    "UPDATE guest_reply_deliveries SET next_attempt_at=now() WHERE status='pending'",
  );
  await worker.drain();
  await worker.drain();
  assert.equal(sends.length, 6);
  assert.equal(sends[5].uuid, sends[4].uuid);
  const [unknown] = await db.query<{ status: string }[]>(
    'SELECT status FROM guest_reply_deliveries WHERE id=$1',
    [sends[5].uuid],
  );
  assert.equal(unknown.status, 'unknown');
  const records = await h.call<{ list: NotificationRecord[] }>(
    root,
    'GET',
    '/system/notifications/records?pageSize=100',
  );
  const uncertain = records.list.find((r) => r.id === sends[5].uuid);
  assert.equal(uncertain?.status, 'unknown');
  assert(uncertain.username);
  assert(
    records.list.some(
      (r) => r.mode === 'digest' && r.status === 'sent' && r.sentAt,
    ),
  );
  assert(!JSON.stringify(records).includes('ou_manager'));
  console.log(
    'Guest reply reminders passed: upgrade, timing, channels, owner, digest, access, cancellation, retry and deduplication.',
  );
}
void main()
  .finally(() => h.close())
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
