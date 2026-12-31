import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { IsolationHarness } from './business-isolation.harness';
import { MailSync } from '../src/mail/mail.sync';
import { mailSignature } from '../src/mail/mail-signature';
import { MAILBOX } from '../src/mail/mail.types';
import type { RemoteMail } from '../src/mail/alimail.provider';

const h = new IsolationHarness({}, { mail: true });
const deletePermission = 'mail:message:delete';

async function main() {
  const thread = randomUUID(),
    message = randomUUID();
  await h.start({
    from: 1796256034000,
    seed: async () => {
      await h.db.query(
        "INSERT INTO mail_threads(id,mailbox,subject,customer_email,has_inbound,last_at) VALUES ($1,$2,'First','test@example.test',true,now())",
        [thread, MAILBOX],
      );
      await h.db.query(
        `INSERT INTO mail_messages(id,thread_id,provider_id,internet_id,direction,state,subject,sender,body,occurred_at)
        VALUES($1,$2,'saved-first','first@example.test','inbound','received','First','{"email":"test@example.test"}','First body','2026-12-01 08:10+08')`,
        [message, thread],
      );
      await h.db.query(
        "INSERT INTO mail_thread_keys(mailbox,internet_id,thread_id) VALUES ($1,'first@example.test',$2)",
        [MAILBOX, thread],
      );
    },
  });
  assert.equal((await h.db.runMigrations()).length, 0);
  const mango = await h.actor('headquarters', 'ROOT', null, undefined, 'mango');
  const hou = await h.actor(
    'website',
    'BUSINESS_MANAGER',
    null,
    undefined,
    'houyue',
  );
  const other = await h.actor('website', 'BUSINESS_MANAGER');
  const boss = await h.actor('headquarters', 'BOSS');
  const path = '/mail/threads/' + thread;
  const endpoint = (id: string) => path + '/messages/' + id;
  const get = () =>
    h.call<{
      version: number;
      canDeleteMessage: boolean;
      messages: {
        id: string;
        quotedHistory: { position: number; body: string }[];
      }[];
    }>(mango, 'GET', path);
  const setPath = (identity: string) => '/system/identity-access/' + identity;
  assert.equal((await get()).canDeleteMessage, true);
  assert.equal(
    (await h.call<{ canDeleteMessage: boolean }>(hou, 'GET', path))
      .canDeleteMessage,
    false,
  );
  for (const a of [other, boss]) {
    const config = await h.call<{ actions: { key: string }[] }>(
      mango,
      'GET',
      setPath(a.identityId),
    );
    assert(!config.actions.some((item) => item.key === deletePermission));
  }
  await h.call(
    hou,
    'DELETE',
    endpoint(message),
    { version: 1 },
    403,
    'AUTH_FORBIDDEN',
  );
  await h.call(mango, 'PUT', setPath(hou.identityId), {
    version: 0,
    settings: { [deletePermission]: true },
  });
  const login = await h.call<{ accessToken: string }>(
    undefined,
    'POST',
    '/auth/login',
    {
      username: 'houyue',
      scope: 'website',
      password: 'isolation-fixture-password',
    },
  );
  const enabledHou = { ...hou, token: login.accessToken };
  assert(
    (await h.call<{ canDeleteMessage: boolean }>(enabledHou, 'GET', path))
      .canDeleteMessage,
  );
  const mail: RemoteMail = {
    internetId: 'next@example.test',
    providerId: 'saved-next',
    refs: ['first@example.test'],
    subject: 'Second',
    sender: { email: 'test@example.test' },
    recipients: [{ email: MAILBOX }],
    cc: [],
    replyTo: [],
    body: 'Second body',
    occurredAt: new Date('2026-12-01T01:00:00Z'),
    isRead: false,
    attachments: [],
  };
  const ingest = () =>
    h.db.transaction((m) => h.get(MailSync).ingest(m, mail, true));
  await ingest();
  const [next] = await h.db.query<{ id: string }[]>(
    "SELECT id FROM mail_messages WHERE provider_id='saved-next'",
  );
  for (const id of [message, next.id]) {
    await h.db.query(
      `INSERT INTO mail_message_quotes(message_id,position,sender,sent_at_text,body)
      VALUES($1,1,'older@example.test','2026-11-30 10:00','history')`,
      [id],
    );
  }
  await h.db.query(
    `INSERT INTO mail_message_quotes(message_id,position,sender,sent_at_text,body)
    VALUES($1,2,'test@example.test','2026-12-01 08:10','First body')`,
    [next.id],
  );
  await h.db.query(
    "UPDATE mail_messages SET body='Second body with history',authored_body='Second body' WHERE id=$1",
    [next.id],
  );
  const originalUrl = endpoint(next.id) + '/body?part=original';
  const search = (keyword: string) =>
    '/mail/threads?keyword=' + encodeURIComponent(keyword);
  const quotedResult = await h.page(mango, search('history'), [thread]);
  assert.partialDeepStrictEqual(quotedResult.list[0], {
    searchSnippet: 'history',
  });
  await h.page(mango, search('first body'), [thread]);
  assert.equal(
    (await h.call<{ body: string }>(mango, 'GET', originalUrl)).body,
    'Second body with history',
  );
  await h.call(enabledHou, 'DELETE', endpoint(next.id), {
    version: 1,
    quotePosition: 1,
  });
  for (const id of [message, next.id])
    await h.call(
      mango,
      'GET',
      endpoint(id) + '/body?part=quote&quotePosition=1',
      undefined,
      404,
      'NOT_FOUND',
    );
  assert.equal(
    (await h.call<{ body: string }>(mango, 'GET', originalUrl)).body,
    'Second body',
  );
  const afterQuote = await get();
  const hidden = await h.call<{ searchMatches: unknown }>(
    mango,
    'GET',
    '/mail/threads/' + thread + '?keyword=history',
  );
  assert.deepEqual(hidden.searchMatches, []);
  await h.page(mango, search('history'), []);
  await h.page(mango, search('first body'), [thread]);
  assert.equal(afterQuote.messages.length, 2);
  assert(afterQuote.messages.every((m) => m.quotedHistory.length === 0));
  await h.call(
    mango,
    'DELETE',
    endpoint(message),
    { version: 1 },
    409,
    'CONFLICT',
  );
  const [attachment] = await h.db.query<{ id: string }[]>(
    "INSERT INTO mail_attachments(message_id,file_name,size_bytes,object_key) VALUES ($1,'example.pdf',5,'test-key') RETURNING id",
    [message],
  );
  await h.call(mango, 'DELETE', endpoint(message), {
    version: afterQuote.version,
  });
  await h.call(
    mango,
    'GET',
    path + '/attachments/' + attachment.id + '/download',
    undefined,
    404,
    'NOT_FOUND',
  );
  await h.call(
    mango,
    'GET',
    endpoint(message) + '/body?part=original',
    undefined,
    404,
    'NOT_FOUND',
  );
  const remain = await get();
  await h.page(mango, search('first body'), []);
  await h.page(mango, search('second body'), [thread]);
  assert.deepEqual(
    remain.messages.map((m) => [m.id, m.quotedHistory.length]),
    [[next.id, 0]],
  );
  await h.call(
    mango,
    'POST',
    endpoint(message) + '/reply',
    undefined,
    404,
    'NOT_FOUND',
  );
  assert.deepEqual(
    await h.call(mango, 'DELETE', endpoint(next.id), {
      version: remain.version,
    }),
    { threadId: thread, empty: true },
  );
  await ingest();
  await h.page(mango, '/mail/threads', []);
  await h.call(mango, 'GET', path, undefined, 404, 'NOT_FOUND');
  assert.equal(
    (await h.call<{ unreadCount: number }>(mango, 'GET', '/mail/summary'))
      .unreadCount,
    0,
  );
  mail.internetId = 'new-reply@example.test';
  mail.providerId = 'new-reply';
  await ingest();
  assert.equal((await get()).messages.length, 1);
  const reopened = await get();
  const inboundId = reopened.messages[0].id;
  const draft = await h.call<{ id: string }>(
    enabledHou,
    'POST',
    endpoint(inboundId) + '/reply',
    undefined,
    201,
  );
  const signature = mailSignature('Alex');
  const [sent] = await h.db.query<{ id: string }[]>(
    `INSERT INTO mail_messages(thread_id,direction,state,subject,sender,body,signature,occurred_at)
     VALUES ($1,'outbound','sent','Sent','{"email":"example@example.test"}','Confirmed',$2,'2026-12-01 08:15+08') RETURNING id`,
    [thread, signature],
  );
  await h.db.query(
    `INSERT INTO mail_attachments(message_id,file_name,size_bytes) VALUES ($1,'trip.pdf',5)`,
    [sent.id],
  );
  const quoted =
    'Confirmed\n<lynxtour-signature.png>\n' + signature + '\n<trip.pdf>';
  await h.db.query(
    `INSERT INTO mail_message_quotes(message_id,position,sender,sent_at_text,body)
     VALUES ($1,1,'example@example.test','2026-12-01 08:15',$2),
            ($1,2,'example@example.test','2026-12-01 08:15',$3)`,
    [inboundId, quoted, 'Changed dates\n' + quoted],
  );
  const visibleQuotes = (await get()).messages.flatMap((m) => m.quotedHistory);
  assert.equal(visibleQuotes.length, 1);
  assert.equal(visibleQuotes[0].position, 2);
  assert.equal(
    (
      await h.call<{ body: string }>(
        mango,
        'GET',
        endpoint(inboundId) + '/body?part=quote&quotePosition=2',
      )
    ).body,
    'Changed dates\n' + quoted,
  );
  await h.call(mango, 'DELETE', endpoint(sent.id), {
    version: reopened.version,
  });
  const afterSent = await get();
  assert.deepEqual(afterSent.messages[0].quotedHistory, visibleQuotes);
  assert.deepEqual(
    afterSent.messages.map((m) => m.id),
    [inboundId],
  );
  assert.deepEqual(
    await h.call(mango, 'DELETE', endpoint(inboundId), {
      version: afterSent.version,
    }),
    { threadId: thread, empty: true },
  );
  await h.page(mango, '/mail/threads', []);
  const privateDetail = await h.call<{ messages: { id: string }[] }>(
    enabledHou,
    'GET',
    path,
  );
  assert.deepEqual(
    privateDetail.messages.map((m) => m.id),
    [draft.id],
  );
  console.log(
    'Local mail deletion passed: upgraded rows, scoped grants, single quote and duplicates, single message, version conflict, empty thread, resync and new reply.',
    h.requests,
    'HTTP checks',
  );
}
void main()
  .finally(() => h.close())
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
