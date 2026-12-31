import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { Actor, IsolationHarness } from './business-isolation.harness';
import { MailSync } from '../src/mail/mail.sync';
import {
  AliMailError,
  AliMailProvider,
  RemoteMail,
  OutgoingMail,
} from '../src/mail/alimail.provider';
import { MAILBOX, MailMessage, MailThread } from '../src/mail/mail.types';
import type { mailDetailMessages } from '../src/mail/mail-detail';
import type { CustomerNotes } from '../src/whatsapp/whatsapp.types';
import { MediaStorage } from '../src/media/media.storage';

type MailRuntimeState = {
  environment: string;
  version: number;
  inboundAvailable: boolean;
  outboundAvailable: boolean;
  sentSyncAvailable: boolean;
  sentSyncEnabled: boolean;
  inboundEnabled: boolean;
  outboundEnabled: boolean;
};

type MailIntegrationState = {
  runtime: MailRuntimeState;
  mailboxes: {
    mailbox: string;
    inbox: {
      state: string;
      lastCompletedAt: string | null;
      lastErrorAt: string | null;
    };
    sent: { state: string; lastCompletedAt: string | null };
  }[];
};

async function main() {
  const h = new IsolationHarness(
    { OSS_MEDIA_ENVIRONMENT: 'dev' },
    { mail: true },
  );
  const countryId = randomUUID();
  const firstText =
    'Body first ' + 'Long itinerary. '.repeat(200) + 'Final stop';
  const firstBody =
    firstText +
    '\nOn 5 Nov 2026, at 15:06, Office <office@example.test> wrote:\nEarlier turn';
  try {
    await h.start({
      from: 1796256024000,
      seed: async () => {
        await h.db.query(
          `INSERT INTO system_business_dictionary_items(id,type_id,code,name,english_name) SELECT $1,id,'MAIL_TEST','测试地区','Test region' FROM system_business_dictionary_types WHERE code='country-region'`,
          [countryId],
        );
        // A real pre-upgrade thread must keep its source, unread state and version.
        const [old] = await h.db.query<{ id: string }[]>(
          "INSERT INTO mail_threads(mailbox,subject,customer_email,customer_name,last_at,has_inbound) VALUES($1,'Same subject','client@example.test','Customer','2026-11-26T01:02:00Z',true) RETURNING id",
          [MAILBOX],
        );
        await h.db.query(
          `INSERT INTO mail_messages(thread_id,direction,state,provider_id,internet_id,subject,sender,recipients,reply_to,body,occurred_at)
           VALUES($1,'inbound','received','first','first@example.test','Same subject',$2,$3,$4,$5,'2026-11-26T01:02:00Z')`,
          [
            old.id,
            { email: 'client@example.test', name: 'Customer' },
            JSON.stringify([{ email: MAILBOX }]),
            JSON.stringify([{ email: 'first-reply@example.test' }]),
            firstBody,
          ],
        );
        await h.db.query(
          "INSERT INTO mail_thread_keys(mailbox,internet_id,thread_id) VALUES($1,'first@example.test',$2)",
          [MAILBOX, old.id],
        );
        await h.db.query(
          "INSERT INTO mail_sync(mailbox,folder,start_at,floor_at) VALUES($1,'2','2026-11-26T00:00:00Z','2026-11-26T00:00:00Z')",
          [MAILBOX],
        );
      },
    });
    assert.equal((await h.db.runMigrations()).length, 0);
    const mgr = await h.actor('website', 'BUSINESS_MANAGER');
    const admin = await h.actor(
      'headquarters',
      'ROOT',
      null,
      undefined,
      'mango',
    );
    const alice = await h.actor('website'),
      bob = await h.actor('website');
    const other = await h.actor('linxi');
    const otherRoot = await h.actor('headquarters', 'ROOT');
    await h.db.query(
      "INSERT INTO identity_roles(identity_id,role_id) SELECT $1,id FROM roles WHERE code='COORDINATOR'",
      [mgr.identityId],
    );
    await h.db.query(
      "UPDATE users SET english_name='Alice',nickname='Mira小周' WHERE id=$1",
      [alice.id],
    );
    await h.db.query(
      "UPDATE users SET english_name='Bob',nickname='Taro小许' WHERE id=$1",
      [bob.id],
    );
    const remote = (
      id: string,
      refs: string[] = [],
      subject = 'Same subject',
    ): RemoteMail => ({
      providerId: id,
      internetId: id + '@example.test',
      refs,
      subject,
      sender: { email: 'client@example.test', name: 'Customer' },
      recipients: [{ email: MAILBOX }],
      cc: [],
      replyTo: [{ email: 'reply@example.test' }],
      body: 'Body ' + id,
      occurredAt: new Date('2026-11-26T01:02:00Z'),
      isRead: false,
      attachments: [],
    });
    const a = remote('first'),
      b = remote('second', [a.internetId!]),
      separate = remote('third');
    a.body = firstBody;
    separate.body =
      'Latest reply\nOn 20 Nov 2026, at 10:00, Customer <client@example.test> wrote:\nFirst request\n' +
      'On 19 Nov 2026, at 10:00, Office <office@example.test> wrote:\nEarlier outbound message';
    b.body =
      'Body second\nOn 26 Nov 2026, at 09:02, Customer <client@example.test> wrote:\n' +
      firstBody;
    b.occurredAt = new Date('2026-11-26T02:03:00Z');
    b.attachments = [{ id: 'attachment', name: 'sample.pdf', size: 4 }];
    const sync = h.get(MailSync),
      provider = h.get(AliMailProvider),
      storage = h.get(MediaStorage);
    const messages = new Map([a, b, separate].map((m) => [m.providerId, m]));
    const objects = new Map<string, Buffer>();
    const uploads = new Map<string, Buffer>();
    const drafts: OutgoingMail[] = [];
    let sendCalls = 0,
      unknown = false;
    const mailboxOptions = (actor: typeof mgr) =>
      h.call<{
        mailboxes: string[];
        canSwitch: boolean;
        signature: { name: string } | null;
        sendBlockedReason: string | null;
      }>(actor, 'GET', '/mail/mailboxes');
    const integration = () =>
      h.call<MailIntegrationState>(admin, 'GET', '/mail/integration');
    const updateRuntime = (
      actor: Actor,
      body: unknown,
      status = 200,
      code = 'SUCCESS',
    ) =>
      h.call<MailRuntimeState>(
        actor,
        'PUT',
        '/mail/integration/runtime',
        body,
        status,
        code,
      );
    assert.deepEqual((await mailboxOptions(mgr)).mailboxes, []);
    const unavailable = await integration();
    assert.equal(unavailable.runtime.environment, 'local');
    assert.equal(unavailable.runtime.inboundAvailable, false);
    assert.equal(unavailable.runtime.outboundAvailable, false);
    assert.equal(unavailable.runtime.sentSyncAvailable, false);
    assert.equal(unavailable.runtime.sentSyncEnabled, false);
    assert.equal(unavailable.mailboxes[0].sent.state, 'disabled');
    await updateRuntime(
      admin,
      { version: unavailable.runtime.version, sentSyncEnabled: true },
      409,
      'CONFLICT',
    );
    assert.equal(unavailable.mailboxes[0].inbox.state, 'disabled');
    await updateRuntime(
      admin,
      { version: unavailable.runtime.version, inboundEnabled: true },
      409,
      'CONFLICT',
    );
    const [preservedSync] = await h.db.query<{ startAt: Date }[]>(
      `SELECT start_at AS "startAt" FROM mail_sync WHERE mailbox=$1 AND folder='2'`,
      [MAILBOX],
    );
    assert.equal(
      preservedSync.startAt.toISOString(),
      '2026-11-26T00:00:00.000Z',
    );
    Object.defineProperties(provider, {
      enabled: { get: () => true },
      startAt: { get: () => '2026-11-26T00:00:00Z' },
    });
    assert.deepEqual((await mailboxOptions(mgr)).mailboxes, [MAILBOX]);
    assert.equal((await mailboxOptions(mgr)).canSwitch, true);
    assert.equal((await mailboxOptions(alice)).signature?.name, 'Alice');
    assert.equal((await mailboxOptions(alice)).sendBlockedReason, null);
    assert.equal((await mailboxOptions(alice)).canSwitch, false);
    await h.call(
      other,
      'GET',
      '/mail/mailboxes',
      undefined,
      403,
      'AUTH_FORBIDDEN',
    );
    let resume = false;
    provider.list = (folder, _start, _end, cursor) => {
      if (folder === '1')
        return Promise.resolve({ messages: [], hasMore: false });
      if (!cursor && !resume)
        return Promise.resolve({
          messages: [{ id: 'first' }],
          hasMore: true,
          nextCursor: 'next',
        });
      if (cursor) resume = true;
      return Promise.resolve({
        messages: [...messages.values()].map((m) => ({ id: m.providerId })),
        hasMore: false,
      });
    };
    provider.message = (id) => Promise.resolve(messages.get(id)!);
    provider.download = () => Promise.resolve(new Response('file'));
    provider.createReply = (input) => {
      drafts.push(input);
      return Promise.resolve({
        id: 'remote-' + drafts.length,
        internetId: 'draft-' + input.id + '@example.test',
      });
    };
    provider.upload = (_mailbox, _id, name, bytes) => {
      uploads.set(name, bytes);
      return Promise.resolve();
    };
    provider.send = () => {
      sendCalls++;
      return unknown
        ? Promise.reject(new Error('connection lost'))
        : Promise.resolve();
    };
    storage.putMail = async (key, obj, size) => {
      const chunks: Buffer[] = [];
      if (obj instanceof Readable)
        for await (const part of obj as AsyncIterable<Buffer>)
          chunks.push(part);
      else chunks.push(obj);
      const data = Buffer.concat(chunks);
      assert.equal(data.length, size);
      objects.set(key, data);
      return { etag: 'fixture' };
    };
    storage.signDocument = (key) => {
      assert.match(key, /^private\/dev\/email\//);
      return Promise.resolve({
        url:
          'data:application/octet-stream;base64,' +
          objects.get(key)!.toString('base64'),
      });
    };
    storage.remove = (keys) => {
      keys.forEach((k) => objects.delete(k));
      return Promise.resolve({ deleted: true });
    };
    await sync.poll();
    await sync.poll();
    await sync.poll();
    assert(resume);
    const list = await h.call<{ list: MailThread[]; total: number }>(
      mgr,
      'GET',
      '/mail/threads?view=unassigned',
    );
    assert.equal(list.total, 2);
    const unread = (who: typeof mgr) =>
      h.call<{ unreadCount: number }>(who, 'GET', '/mail/summary');
    assert.equal((await unread(mgr)).unreadCount, 3);
    assert.equal((await unread(alice)).unreadCount, 0);
    await h.call(
      other,
      'GET',
      '/mail/summary',
      undefined,
      403,
      'AUTH_FORBIDDEN',
    );
    // Sent Items can arrive before the inbox page that contains the original.
    const delayed = remote('late-original');
    await h.db.transaction((m) =>
      sync.ingest(
        m,
        {
          ...remote('external-sent', [delayed.internetId!]),
          sender: { email: MAILBOX },
        },
        false,
      ),
    );
    assert.equal(
      (await h.call<{ total: number }>(mgr, 'GET', '/mail/threads')).total,
      2,
    );
    await h.db.transaction((m) => sync.ingest(m, delayed, true));
    await h.db.transaction((m) =>
      sync.ingest(m, { ...delayed, providerId: 'duplicate-copy' }, true),
    );
    const [late] = await h.db.query<{ id: string; count: number }[]>(
      "SELECT thread_id AS id,count(*)::int AS count FROM mail_messages WHERE thread_id=(SELECT thread_id FROM mail_messages WHERE provider_id='late-original') GROUP BY thread_id",
    );
    assert.equal(late.count, 2);
    const [thread] = await h.db.query<{ id: string }[]>(
      "SELECT thread_id AS id FROM mail_messages WHERE provider_id='first'",
    );
    const path = '/mail/threads/' + thread.id;
    const detail = (actor = mgr) =>
      h.call<
        MailThread & {
          messages: ReturnType<typeof mailDetailMessages>;
          canAssign: boolean;
          assignmentBlockedReason: string | null;
          canUpdateCustomer: boolean;
          ledger: { id: string; orderNo: string } | null;
          canCreateLedger: boolean;
        }
      >(actor, 'GET', path);
    const initialDetail = await detail();
    assert.ok(!('searchMatches' in initialDetail));
    const original = initialDetail.messages;
    assert.equal(original.length, 2);
    const source = original.find((msg) => msg.body === 'Body second')!;
    const firstMessage = original.find((msg) => msg.bodyDeferred)!;
    assert.equal(firstMessage.hasOriginal, true);
    assert.equal(firstMessage.body, firstText.slice(0, 160).trimEnd() + '…');
    assert(!JSON.stringify(original).includes('Final stop'));
    assert.equal(JSON.stringify(original).includes('On 5 Nov 2026'), false);
    const searchDetail = (keyword: string, actor = mgr) =>
      h.call<{
        searchMatches?: { sourceMessageId: string; quotePosition?: number }[];
        messages: ReturnType<typeof mailDetailMessages>;
      }>(actor, 'GET', path + '?keyword=' + encodeURIComponent(keyword));
    const firstHit = { sourceMessageId: firstMessage.id };
    assert.deepEqual((await searchDetail(' body ')).searchMatches, [
      firstHit,
      { sourceMessageId: source.id },
    ]);
    const longHit = await searchDetail('FINAL STOP');
    assert.deepEqual(longHit.searchMatches, [firstHit]);
    assert.deepEqual(longHit.messages, original);
    assert.deepEqual((await searchDetail('earlier TURN')).searchMatches, [
      {
        ...firstHit,
        quotePosition: 1,
      },
    ]);
    assert.deepEqual((await searchDetail('Body second')).searchMatches, [
      {
        sourceMessageId: source.id,
      },
    ]);
    assert.deepEqual((await searchDetail('Fina_ stop')).searchMatches, []);
    assert.equal((await searchDetail('  ')).searchMatches, undefined);
    await h.call(
      mgr,
      'GET',
      path + '?keyword=' + 'a'.repeat(201),
      undefined,
      400,
      'VALIDATION_ERROR',
    );
    const bodyPath = (id: string, part: string) =>
      path + '/messages/' + id + '/body?part=' + part;
    const readBody = (id: string, part: string) =>
      h.call<Pick<MailMessage, 'body' | 'replyContent'>>(
        mgr,
        'GET',
        bodyPath(id, part),
      );
    assert.equal((await readBody(firstMessage.id, 'current')).body, firstText);
    assert.equal((await readBody(firstMessage.id, 'original')).body, firstBody);
    assert.equal(
      (await readBody(firstMessage.id, 'quote&quotePosition=1')).body,
      'Earlier turn',
    );
    for (const part of [
      'quote',
      'quote&quotePosition=0',
      'original&quotePosition=1',
      'invalid',
    ])
      await h.call(
        mgr,
        'GET',
        bodyPath(source.id, part),
        undefined,
        400,
        'VALIDATION_ERROR',
      );
    assert.deepEqual(
      firstMessage.quotedHistory.map((q) => [
        q.sourceMessageId,
        q.position,
        q.sentAt,
        q.body,
      ]),
      [[firstMessage.id, 1, '2026-11-05 15:06', 'Earlier turn']],
    );
    assert.equal(source.hasOriginal, true);
    assert.deepEqual(source.quotedHistory, []);
    const quoteCount = await h.db.query<{ count: number }[]>(
      'SELECT count(*)::int AS count FROM mail_message_quotes WHERE message_id=ANY($1::uuid[])',
      [[source.id, firstMessage.id]],
    );
    assert.equal(quoteCount[0].count, 3);
    assert(source.attachments[0].available);
    assert.equal(
      (
        await h.call<{ url: string }>(
          mgr,
          'GET',
          path + '/attachments/' + source.attachments[0].id + '/download',
        )
      ).url.split(',')[1],
      Buffer.from('file').toString('base64'),
    );
    await h.call(bob, 'GET', path, undefined, 404, 'NOT_FOUND');
    await h.call(
      other,
      'GET',
      '/mail/threads',
      undefined,
      403,
      'AUTH_FORBIDDEN',
    );
    const archiveTarget = list.list.find((row) => row.id !== thread.id)!;
    assert.equal(archiveTarget.archived, false);
    assert.equal((await detail()).archived, false);
    const archivePath = '/mail/threads/' + archiveTarget.id + '/archive';
    const setArchive = (archived: boolean, version: number) =>
      h.call<{ id: string; archived: boolean; version: number }>(
        mgr,
        'PUT',
        archivePath,
        { archived, version },
      );
    const version = archiveTarget.version;
    const beforeArchive = await unread(mgr);
    const archived = await setArchive(true, version);
    assert.deepEqual(archived, {
      id: archiveTarget.id,
      archived: true,
      version: version + 1,
    });
    assert.deepEqual(await setArchive(true, archived.version), archived);
    await h.call(
      mgr,
      'PUT',
      archivePath,
      { archived: false, version },
      409,
      'CONFLICT',
    );
    await h.call(
      bob,
      'PUT',
      archivePath,
      { archived: false, version: archived.version },
      404,
      'NOT_FOUND',
    );
    await h.call(
      mgr,
      'PUT',
      archivePath,
      { archived: 'false', version: archived.version },
      400,
      'VALIDATION_ERROR',
    );
    await h.call(
      mgr,
      'GET',
      '/mail/threads?archiveStatus=unknown',
      undefined,
      400,
      'VALIDATION_ERROR',
    );
    const filtered = await h.call<{ list: MailThread[]; total: number }>(
      mgr,
      'GET',
      '/mail/threads?archiveStatus=archived&view=unassigned&pageSize=1&mailbox=' +
        MAILBOX,
    );
    assert.equal(filtered.total, 1);
    assert.equal(filtered.list[0].id, archiveTarget.id);
    assert.equal(filtered.list[0].archived, true);
    const search = (keyword: string) =>
      '/mail/threads?keyword=' + encodeURIComponent(keyword);
    await h.page(mgr, search('Earlier outbound message'), []);
    await h.page(
      mgr,
      search('Earlier outbound message') + '&archiveStatus=archived',
      [archiveTarget.id],
    );
    assert.ok(!('searchSnippet' in filtered.list[0]));
    const tail = await h.page(mgr, search('Final STOP'), [thread.id]);
    assert.partialDeepStrictEqual(tail.list[0], {
      searchSnippet: '…' + firstText.slice(-18),
    });
    const repeated = await h.page(mgr, search('Long itinerary'), [thread.id]);
    assert.partialDeepStrictEqual(repeated.list[0], {
      searchSnippet: '…' + firstText.slice(3, 89) + '…',
    });
    await h.page(
      mgr,
      search('final stop') + '&mailbox=another@example.test',
      [],
    );
    await h.page(mgr, search('body'), [thread.id, late.id], 1);
    await h.page(mgr, search('Fi%al stop'), []);
    await h.page(mgr, search('Fina_ stop'), []);
    const activePage = () =>
      h.call<{ list: MailThread[]; total: number }>(
        mgr,
        'GET',
        '/mail/threads',
      );
    assert(
      !(await activePage()).list.some((row) => row.id === archiveTarget.id),
    );
    assert.deepEqual(await unread(mgr), beforeArchive);
    const archivedDetail = await h.call<MailThread & { canArchive: boolean }>(
      mgr,
      'GET',
      '/mail/threads/' + archiveTarget.id,
    );
    assert.equal(archivedDetail.archived, true);
    assert.equal(archivedDetail.canArchive, true);
    const archiveRefs = [separate.internetId!];
    await h.db.transaction(async (m) => {
      await sync.ingest(
        m,
        { ...remote('archived-sent', archiveRefs), sender: { email: MAILBOX } },
        false,
      );
      await sync.ingest(
        m,
        { ...remote('autoreply', archiveRefs), automated: true, isRead: true },
        true,
      );
    });
    assert.deepEqual(await setArchive(true, archived.version), archived);
    await setArchive(false, archived.version);
    assert(
      (await activePage()).list.some((row) => row.id === archiveTarget.id),
    );
    const managerDetail = await detail();
    assert.equal(managerDetail.canAssign, false);
    assert.equal(managerDetail.assignmentBlockedReason, 'permission');
    const adminDetail = await detail(admin);
    assert.equal(adminDetail.canAssign, true);
    assert.equal(adminDetail.assignmentBlockedReason, null);
    await h.call(mgr, 'GET', '/mail/owners', undefined, 403, 'AUTH_FORBIDDEN');
    const owners = await h.call<{ id: string }[]>(admin, 'GET', '/mail/owners');
    assert(owners.some((owner) => owner.id === alice.id));
    for (const actor of [mgr, alice, otherRoot]) {
      await h.call(
        actor,
        'POST',
        path + '/assign',
        { ownerId: alice.id, version: 1 },
        403,
        'AUTH_FORBIDDEN',
      );
    }
    assert.equal((await detail()).ownerId, null);
    await h.call(
      admin,
      'POST',
      path + '/assign',
      { ownerId: alice.id, version: 1 },
      201,
    );
    await h.call(
      bob,
      'GET',
      path + '/attachments/' + source.attachments[0].id + '/download',
      undefined,
      404,
      'NOT_FOUND',
    );
    assert.equal((await unread(alice)).unreadCount, 2);
    await h.page(alice, search('final stop') + '&view=mine', [thread.id]);
    await h.page(bob, search('final stop'), []);
    assert.equal((await unread(bob)).unreadCount, 0);
    await h.call(
      alice,
      'POST',
      path + '/read',
      { messageIds: original.map((message) => message.id) },
      201,
    );
    assert.equal((await detail()).unreadCount, 0);
    assert.equal((await unread(alice)).unreadCount, 0);
    assert.equal((await unread(mgr)).unreadCount, 2);
    const inboxSource = path + '/messages/' + source.id;
    const notesUrl = inboxSource + '/customer-notes';
    const firstNotesUrl =
      path + '/messages/' + original[0].id + '/customer-notes';
    type Notes = CustomerNotes & { customerName: string; version: number };
    const initial = await h.call<Notes>(alice, 'GET', notesUrl);
    assert.equal(initial.customerName, 'Customer');
    assert.equal(initial.requirements, a.subject + '\n\n' + firstText);
    assert.equal(initial.updatedAt, null);
    assert.equal(
      (await h.call<Notes>(alice, 'GET', firstNotesUrl)).contactInfo,
      'first-reply@example.test',
    );
    const base = {
      version: initial.version,
      customerName: 'Mail customer',
      countryItemId: countryId,
      plannedDays: 5,
      pax: 2,
      startDate: '2027-01-12',
      requirements: 'Two guests, five days',
      internalRemark: 'Call after 3 PM',
    };
    await h.call(bob, 'GET', notesUrl, undefined, 404, 'NOT_FOUND');
    await h.call(bob, 'PUT', notesUrl, base, 404, 'NOT_FOUND');
    await h.call(other, 'PUT', notesUrl, base, 403, 'AUTH_FORBIDDEN');
    await h.call(
      alice,
      'PUT',
      notesUrl,
      { ...base, contactInfo: 'forged' },
      400,
      'VALIDATION_ERROR',
    );
    await h.call(
      alice,
      'PUT',
      notesUrl,
      { ...base, destinations: [randomUUID()] },
      400,
      'VALIDATION_ERROR',
    );
    const [foreignSource] = await h.db.query<
      { id: string; threadId: string }[]
    >(
      `SELECT id,thread_id AS "threadId" FROM mail_messages WHERE provider_id='third'`,
    );
    await h.call(
      mgr,
      'GET',
      bodyPath(foreignSource.id, 'original'),
      undefined,
      404,
      'NOT_FOUND',
    );
    await h.call(
      bob,
      'GET',
      bodyPath(source.id, 'current'),
      undefined,
      404,
      'NOT_FOUND',
    );
    const quotedNotes = await h.call<Notes>(
      mgr,
      'GET',
      `/mail/threads/${foreignSource.threadId}/messages/${foreignSource.id}/customer-notes`,
    );
    assert.equal(quotedNotes.requirements, 'First request');
    await h.call(
      alice,
      'PUT',
      path + '/messages/' + foreignSource.id + '/customer-notes',
      base,
      404,
      'NOT_FOUND',
    );
    const savedNotes = await h.call<Notes>(alice, 'PUT', notesUrl, base);
    assert.equal(savedNotes.version, initial.version + 1);
    assert.equal(savedNotes.requirements, base.requirements);
    await h.call(
      mgr,
      'PUT',
      notesUrl,
      { ...base, customerName: 'Stale name' },
      409,
      'CONFLICT',
    );
    const firstNotes = await h.call<Notes>(mgr, 'GET', firstNotesUrl);
    assert.equal(firstNotes.requirements, base.requirements);
    assert.equal(firstNotes.customerName, base.customerName);
    assert.equal(firstNotes.internalRemark, base.internalRemark);
    const found = await h.call<{ list: MailThread[] }>(
      mgr,
      'GET',
      '/mail/threads?keyword=Mail%20customer',
    );
    assert.equal(found.list[0].id, thread.id);
    const byOwner = (actor: Actor, filter = '') =>
      h.call<{ total: number; list: MailThread[] }>(
        actor,
        'GET',
        '/mail/threads?keyword=' + encodeURIComponent('IRA小') + filter,
      );
    const ownerMatch = await byOwner(mgr);
    assert.equal(ownerMatch.total, 1);
    assert.equal(ownerMatch.list[0].id, thread.id);
    assert.equal((await byOwner(bob)).total, 0);
    assert.equal((await byOwner(mgr, '&archiveStatus=archived')).total, 0);
    assert.equal((await readBody(source.id, 'original')).body, b.body);
    const open = () =>
      h.call<MailMessage>(
        alice,
        'POST',
        inboxSource + '/reply',
        undefined,
        201,
      );
    // Discard exercises the same draft ID, actor, version and file cleanup as the reply dialog.
    const disposable = await open();
    await h.call(
      mgr,
      'GET',
      bodyPath(disposable.id, 'current'),
      undefined,
      404,
      'NOT_FOUND',
    );
    const discardPath = path + '/drafts/' + disposable.id;
    const replyTo = (messageId: string) =>
      path + '/messages/' + messageId + '/reply';
    const earlierDraft = await h.call<MailMessage>(
      alice,
      'POST',
      replyTo(firstMessage.id),
      undefined,
      201,
    );
    assert.equal(earlierDraft.originalId, firstMessage.id);
    assert.equal(earlierDraft.recipients[0].email, 'first-reply@example.test');
    assert.notEqual(earlierDraft.id, disposable.id);
    await h.call(
      alice,
      'POST',
      replyTo(disposable.id),
      undefined,
      404,
      'NOT_FOUND',
    );
    await h.call(alice, 'DELETE', path + '/drafts/' + earlierDraft.id, {
      version: earlierDraft.version,
    });
    await h.call(
      mgr,
      'DELETE',
      discardPath,
      { version: disposable.version },
      404,
      'NOT_FOUND',
    );
    const pdf = Buffer.from('%PDF-1.4\\nfixture\\n%%EOF');
    const part = new FormData();
    part.append('file', new Blob([new Uint8Array(pdf)]), 'discard.pdf');
    const withFile = await h.call<MailMessage>(
      alice,
      'POST',
      discardPath + '/attachments',
      part,
      201,
    );
    const file = withFile.attachments[0].id;
    const [pendingFile] = await h.db.query<{ key: string }[]>(
      'SELECT object_key AS key FROM mail_attachments WHERE id=$1',
      [file],
    );
    assert(objects.has(pendingFile.key));
    await h.call(
      alice,
      'DELETE',
      discardPath,
      { version: disposable.version },
      409,
      'CONFLICT',
    );
    assert.equal((await open()).id, disposable.id);
    // A known send failure can be discarded as well.
    await h.db.query("UPDATE mail_messages SET state='failed' WHERE id=$1", [
      disposable.id,
    ]);
    assert.deepEqual(
      await h.call(alice, 'DELETE', discardPath, { version: withFile.version }),
      { id: disposable.id },
    );
    await h.call(
      alice,
      'DELETE',
      discardPath,
      { version: withFile.version },
      404,
      'NOT_FOUND',
    );
    await h.call(
      alice,
      'GET',
      path + '/attachments/' + file + '/download',
      undefined,
      404,
      'NOT_FOUND',
    );
    assert(!(await detail()).messages.some((m) => m.id === disposable.id));
    assert.equal(
      (await detail()).messages.find((m) => m.id === source.id)?.attachments[0]
        .id,
      source.attachments[0].id,
    );
    const [pending] = await h.db.query<{ detached: boolean }[]>(
      'SELECT message_id IS NULL AND removed_at IS NOT NULL AS detached FROM mail_attachments WHERE id=$1',
      [file],
    );
    assert.equal(pending.detached, true);
    await sync.poll();
    assert(!objects.has(pendingFile.key));
    assert.equal(
      (
        await h.db.query<unknown[]>(
          'SELECT id FROM mail_attachments WHERE id=$1',
          [file],
        )
      ).length,
      0,
    );
    const empty = await open();
    assert.notEqual(empty.id, disposable.id);
    await h.call(alice, 'DELETE', path + '/drafts/' + empty.id, {
      version: empty.version,
    });
    const active = await Promise.all([open(), open()]);
    assert.equal(active[0].id, active[1].id);
    let draft = active[0];
    assert.equal(draft.recipients[0].email, 'reply@example.test');
    const draftPath = path + '/drafts/' + draft.id;
    const draftInput = {
      to: ['reply@example.test'],
      cc: ['copy@example.test'],
      subject: 'Re: Same subject',
      body: 'Quote ready\nOn 5 Nov 2026, at 19:06, Guest <first@example.test> wrote:\nEarlier request',
      version: draft.version,
    };
    const replyContent = [
      { insert: 'Quote ready', attributes: { bold: true } },
      { insert: draftInput.body.slice(11) + '\n' },
    ];
    for (const invalid of [
      [{ insert: 'different text\n' }],
      [
        {
          insert: draftInput.body + '\n',
          attributes: { color: 'red;display:none' },
        },
      ],
    ]) {
      await h.call(
        alice,
        'PUT',
        draftPath,
        { ...draftInput, replyContent: invalid },
        400,
        'VALIDATION_ERROR',
      );
    }
    draft = await h.call<MailMessage>(alice, 'PUT', draftPath, {
      replyContent,
      ...draftInput,
      to: [...draftInput.to, MAILBOX.toUpperCase()],
    });
    await h.call(alice, 'PUT', draftPath, draftInput, 409, 'CONFLICT');
    assert.equal((await open()).body, draftInput.body);
    const ownDraft = await h.page(alice, search('Quote ready'), [thread.id]);
    assert.partialDeepStrictEqual(ownDraft.list[0], {
      searchSnippet: draftInput.body.slice(0, 75) + '…',
    });
    await h.page(mgr, search('Quote ready'), []);
    assert.deepEqual((await searchDetail('Quote ready', alice)).searchMatches, [
      {
        sourceMessageId: draft.id,
      },
    ]);
    assert.deepEqual((await searchDetail('Quote ready')).searchMatches, []);
    assert.deepEqual((await open()).replyContent, replyContent);
    const png = await sharp({
      create: { width: 2, height: 2, channels: 3, background: 'red' },
    })
      .png()
      .toBuffer();
    const fixture = (name: string) =>
      readFileSync(resolve(__dirname, '../src/inquiries/fixtures', name));
    const doc = fixture('message.doc');
    const word = fixture('message.docx');
    const files: [string, Buffer][] = [
      ['image.png', png],
      ['quote.pdf', pdf],
    ];
    const attach = async (name: string, bytes: Buffer, status = 201) => {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(bytes)]), name);
      return h.call<MailMessage>(
        alice,
        'POST',
        draftPath + '/attachments',
        form,
        status,
        status === 400 ? 'VALIDATION_ERROR' : 'SUCCESS',
      );
    };
    await attach('trip.doc', doc, 400);
    await attach('trip.DOCX', word, 400);
    await attach('fake.pdf', word, 400);
    await attach('fake.png', doc, 400);
    const atLimit = Buffer.alloc(10 * 1024 * 1024);
    png.copy(atLimit);
    draft = await attach('remove.png', atLimit);
    assert.equal(draft.attachments[0].sizeBytes, atLimit.length);
    await h.db.query(
      "UPDATE mail_attachments SET file_name='legacy.docx' WHERE id=$1",
      [draft.attachments[0].id],
    );
    await h.call(
      alice,
      'POST',
      draftPath + '/send',
      { version: draft.version },
      400,
      'VALIDATION_ERROR',
    );
    assert.equal(sendCalls, 0);
    draft = await h.call<MailMessage>(
      alice,
      'DELETE',
      draftPath + '/attachments/' + draft.attachments[0].id,
    );
    assert.equal(draft.attachments.length, 0);
    await sync.poll();
    const batchForm = new FormData();
    for (const [name, bytes] of files)
      batchForm.append('files', new Blob([new Uint8Array(bytes)]), name);
    draft = await h.call<MailMessage>(
      alice,
      'POST',
      draftPath + '/attachments/batch',
      batchForm,
      201,
    );
    assert.equal(draft.attachments.length, 2);
    await Promise.all(
      [1, 2].map(() =>
        h.call(
          alice,
          'POST',
          draftPath + '/send',
          { version: draft.version },
          201,
        ),
      ),
    );
    assert.equal(sendCalls, 1);
    const delivered = (await detail()).messages.find((m) => m.id === draft.id)!;
    assert.equal(delivered.body, 'Quote ready');
    await h.page(mgr, search('Quote ready'), [thread.id]);
    assert.deepEqual(await readBody(delivered.id, 'current'), {
      body: delivered.body,
      replyContent: delivered.replyContent,
    });
    assert.deepEqual(delivered.replyContent, [
      replyContent[0],
      { insert: '\n' },
    ]);
    assert.equal(delivered.quotedHistory[0].body, 'Earlier request');
    await h.call(
      alice,
      'DELETE',
      draftPath,
      { version: delivered.version },
      409,
      'CONFLICT',
    );
    assert.deepEqual(drafts[0].replyContent, replyContent);
    assert.equal(drafts[0].name, 'Alice');
    assert.equal(drafts[0].parent, b.internetId);
    assert.equal(delivered.refs, undefined);
    const [stored] = await h.db.query<{ refs: string[] }[]>(
      'SELECT refs FROM mail_messages WHERE id=$1',
      [delivered.id],
    );
    assert.deepEqual(stored.refs, [a.internetId, b.internetId]);
    // A customer can reply with only our Message-ID before Sent Items sync runs.
    const directReply = remote('direct-reply', [delivered.internetId!]);
    await h.db.transaction((m) => sync.ingest(m, directReply, true));
    const threadAfterReply = await detail();
    assert.equal(threadAfterReply.ownerId, alice.id);
    assert(
      threadAfterReply.messages.some(
        (message) => message.internetId === directReply.internetId,
      ),
    );
    assert.equal(drafts[0].cc[0].email, 'copy@example.test');
    for (const [name, bytes] of files)
      assert.deepEqual(uploads.get(name), bytes);
    assert(
      (await detail()).messages
        .find((m) => m.id === draft.id)
        ?.signature?.includes('Alice\nTravel Consultant'),
    );
    // Existing sent mail can carry only its original_id from an earlier release.
    await h.db.query("UPDATE mail_messages SET refs='{}' WHERE id=$1", [
      delivered.id,
    ]);
    const nested = await h.call<MailMessage>(
      alice,
      'POST',
      replyTo(delivered.id),
      undefined,
      201,
    );
    assert.equal(nested.originalId, delivered.id);
    assert.deepEqual(
      nested.recipients.map((address) => address.email),
      draftInput.to,
    );
    assert.deepEqual(nested.cc, []);
    const nestedPath = path + '/drafts/' + nested.id;
    const prepared = await h.call<MailMessage>(alice, 'PUT', nestedPath, {
      to: draftInput.to,
      cc: [],
      subject: nested.subject,
      body: 'Following up on my sent mail',
      version: nested.version,
    });
    const nestedSent = await h.call<MailMessage>(
      alice,
      'POST',
      nestedPath + '/send',
      { version: prepared.version },
      201,
    );
    assert.equal(nestedSent.state, 'sent');
    assert.equal(drafts.at(-1)?.parent, delivered.internetId);
    assert.deepEqual(nestedSent.refs, [
      a.internetId,
      b.internetId,
      delivered.internetId,
    ]);
    assert.deepEqual(drafts.at(-1)?.references, nestedSent.refs);
    const closed = await h.call<{ version: number }>(
      alice,
      'PUT',
      path + '/archive',
      { archived: true, version: (await detail()).version },
    );
    await h.db.transaction((m) =>
      sync.ingest(m, { ...directReply, providerId: 'replayed-reply' }, true),
    );
    // Both sent copies must still match if the provider rewrites the parent's Message-ID.
    const sent = {
      ...remote('server-sent', [a.internetId!, b.internetId!]),
      sender: { email: MAILBOX },
      marker: draft.id,
    };
    await h.db.transaction((m) => sync.ingest(m, sent, false));
    const nestedCopy = {
      ...remote('nested-sent', nestedSent.refs),
      marker: nested.id,
      sender: { email: MAILBOX },
    };
    await h.db.transaction((m) => sync.ingest(m, nestedCopy, false));
    assert.equal((await detail()).archived, true);
    assert.equal((await detail()).version, closed.version);
    await h.db.transaction((m) =>
      sync.ingest(m, remote('follow-up', [sent.internetId!]), true),
    );
    const reopened = await detail();
    assert.equal(reopened.archived, false);
    assert.equal(reopened.version, closed.version + 1);
    assert.equal(reopened.ownerId, alice.id);
    for (const actor of [mgr, admin, alice]) {
      const page = await h.call<{ list: MailThread[] }>(
        actor,
        'GET',
        '/mail/threads',
      );
      assert(page.list.some((row) => row.id === thread.id));
    }
    const reconciled = reopened.messages;
    assert.equal(reconciled.length, 6);
    assert.equal(
      reconciled.find((message) => message.id === nested.id)?.internetId,
      nestedCopy.internetId,
    );
    const inquiryInput = {
      countryItemId: countryId,
      customerName: 'Inquiry name',
      plannedDays: savedNotes.plannedDays,
      startDate: savedNotes.startDate,
      pax: savedNotes.pax,
      requirements: savedNotes.requirements,
      internalRemark: savedNotes.internalRemark,
      contactChannel: 'Website',
      contactInfo: 'forged',
      acquisitionSource: 'forged',
      version: (await detail()).version,
    };
    await h.call(
      alice,
      'POST',
      path + '/messages/' + delivered.id + '/inquiry',
      inquiryInput,
      404,
      'NOT_FOUND',
    );
    const inquiries = await Promise.all(
      [1, 2].map(() =>
        h.call<{ inquiryId: string; created: boolean }>(
          alice,
          'POST',
          inboxSource + '/inquiry',
          inquiryInput,
          201,
        ),
      ),
    );
    assert.equal(inquiries[0].inquiryId, inquiries[1].inquiryId);
    assert.equal(inquiries.filter((i) => i.created).length, 1);
    const inquiryPath = '/website/inquiries/' + inquiries[0].inquiryId;
    const inquiry = await h.call<{
      ownerId: string;
      receivedAt: string;
      contactChannel: string;
      contactInfo: string;
      acquisitionSource: string;
      mailSource: { messageId: string };
      requirements: string;
      internalRemark: string;
      plannedDays: number;
      version: number;
    }>(alice, 'GET', inquiryPath);
    assert.equal(inquiry.ownerId, alice.id);
    assert.equal(inquiry.receivedAt, '2026-11-26 10:03');
    assert.equal(inquiry.contactInfo, 'reply@example.test');
    assert.equal(inquiry.contactChannel, 'Email');
    assert.equal(inquiry.acquisitionSource, '');
    assert.equal(inquiry.mailSource.messageId, source.id);
    assert.equal(inquiry.requirements, base.requirements);
    assert.equal(inquiry.internalRemark, base.internalRemark);
    assert.equal(inquiry.plannedDays, base.plannedDays);
    assert.equal((await detail()).customerName, 'Inquiry name');
    assert.equal((await detail()).canCreateLedger, false);
    assert.equal(
      (await h.call<{ canCreateLedger: boolean }>(alice, 'GET', path))
        .canCreateLedger,
      true,
    );
    const retry = await open();
    const retryPath = path + '/drafts/' + retry.id;
    const saved = await h.call<MailMessage>(alice, 'PUT', retryPath, {
      ...draftInput,
      version: retry.version,
    });
    unknown = true;
    const uncertain = await h.call<MailMessage>(
      alice,
      'POST',
      retryPath + '/send',
      { version: saved.version },
      201,
    );
    assert.equal(uncertain.state, 'unknown');
    assert.equal((await detail(admin)).assignmentBlockedReason, 'send_unknown');
    await h.call(
      alice,
      'POST',
      replyTo(uncertain.id),
      undefined,
      404,
      'NOT_FOUND',
    );
    await h.call(
      alice,
      'DELETE',
      retryPath,
      { version: uncertain.version },
      409,
      'CONFLICT',
    );
    await h.call(
      alice,
      'POST',
      retryPath + '/send',
      { version: uncertain.version },
      201,
    );
    assert.equal(sendCalls, 3);
    await h.call(
      admin,
      'POST',
      path + '/assign',
      { ownerId: bob.id, version: (await detail()).version },
      409,
      'CONFLICT',
    );
    await h.db.transaction((m) =>
      sync.ingest(
        m,
        {
          ...sent,
          providerId: 'confirmed',
          internetId: 'confirmed@example.test',
          marker: saved.id,
        },
        false,
      ),
    );
    const listCanTransfer = async (actor: typeof mgr) => {
      const { list: rows } = await h.call<{
        list: { id: string; canTransfer: boolean }[];
      }>(actor, 'GET', '/website/inquiries?businessUnit=website');
      return rows.find((row) => row.id === inquiries[0].inquiryId)?.canTransfer;
    };
    assert.equal(await listCanTransfer(mgr), false);
    assert.equal(await listCanTransfer(admin), true);
    await h.call(
      mgr,
      'POST',
      inquiryPath + '/transfer',
      { version: inquiry.version, ownerId: bob.id, reason: 'transfer' },
      403,
      'AUTH_FORBIDDEN',
    );
    assert.equal((await detail()).ownerId, alice.id);
    await h.call(
      admin,
      'POST',
      inquiryPath + '/transfer',
      { version: inquiry.version, ownerId: bob.id, reason: 'transfer' },
      201,
    );
    assert.equal((await detail()).ownerId, bob.id);
    assert.equal((await byOwner(mgr)).total, 0);
    const transferred = await h.call<{ list: MailThread[] }>(
      bob,
      'GET',
      '/mail/threads?view=mine&keyword=' + encodeURIComponent('小许'),
    );
    assert.equal(transferred.list[0].id, thread.id);
    await h.call(alice, 'GET', path, undefined, 404, 'NOT_FOUND');
    const ledger = await h.call<{ id: string }>(
      bob,
      'POST',
      '/ledgers/direct',
      {
        websiteInquiryId: inquiries[0].inquiryId,
        receivedDate: '2026-11-26',
        source: 'Synthetic',
        operatorId: bob.id,
        itinerary: 'Synthetic title',
      },
      201,
    );
    assert.equal((await detail()).ledger?.id, ledger.id);
    assert.equal((await detail()).canCreateLedger, false);
    await h.call(
      alice,
      'PUT',
      notesUrl,
      { ...base, version: (await detail()).version },
      404,
      'NOT_FOUND',
    );
    await h.db.query('DELETE FROM direct_ledgers WHERE id=$1', [ledger.id]);
    await h.call(
      admin,
      'POST',
      path + '/assign',
      { ownerId: alice.id, version: (await detail()).version },
      409,
      'CONFLICT',
    );
    const secondMailbox = 'another@example.test';
    await h.db.query(
      "INSERT INTO mail_sync(mailbox,folder,start_at,floor_at) VALUES ($1,'1',now(),now()),($1,'2',now(),now())",
      [secondMailbox],
    );
    assert.deepEqual((await mailboxOptions(mgr)).mailboxes, [
      MAILBOX,
      secondMailbox,
    ]);
    const secondPage = (actor: typeof mgr, page = 1) =>
      h.call<{ list: MailThread[]; total: number }>(
        actor,
        'GET',
        '/mail/threads?' +
          new URLSearchParams({
            mailbox: secondMailbox,
            keyword: 'Same subject',
            pageSize: '1',
            page: String(page),
          }).toString(),
      );
    assert.equal((await secondPage(mgr)).total, 0);
    await h.db.query(
      `WITH threads AS (INSERT INTO mail_threads(mailbox,subject,customer_email,last_at,has_inbound,owner_id)
       VALUES ($1,'Same subject','client@example.test',now(),true,$2),
              ($1,'Same subject','client@example.test',now(),true,NULL) RETURNING id)
       INSERT INTO mail_messages(thread_id,direction,state,subject,sender)
       SELECT id,'inbound','received','Same subject','{"email":"client@example.test"}' FROM threads`,
      [secondMailbox, alice.id],
    );
    const first = await secondPage(mgr);
    const next = await secondPage(mgr, 2);
    assert.equal(first.total, 2);
    assert.equal(next.total, 2);
    assert.equal(next.list[0].mailbox, secondMailbox);
    assert.notEqual(first.list[0].id, next.list[0].id);
    const assigned = await secondPage(alice);
    assert.equal(assigned.total, 1);
    assert.equal((await secondPage(bob)).total, 0);
    const secondThread = assigned.list[0].id;
    await h.call(
      alice,
      'POST',
      '/mail/threads/' + secondThread + '/messages/' + delivered.id + '/reply',
      undefined,
      404,
      'NOT_FOUND',
    );
    const [secondSource] = await h.db.query<{ id: string }[]>(
      `INSERT INTO mail_messages(thread_id,direction,state,internet_id,subject,sender,body)
       VALUES ($1,'inbound','received','second-box@example.test','Same subject',$2,'Hello') RETURNING id`,
      [secondThread, JSON.stringify({ email: 'client@example.test' })],
    );
    const secondDraft = await h.call<MailMessage>(
      alice,
      'POST',
      '/mail/threads/' +
        secondThread +
        '/messages/' +
        secondSource.id +
        '/reply',
      undefined,
      201,
    );
    assert.equal(secondDraft.sender.email, secondMailbox);
    const secondDraftPath =
      '/mail/threads/' + secondThread + '/drafts/' + secondDraft.id;
    const ready = await h.call<MailMessage>(alice, 'PUT', secondDraftPath, {
      ...draftInput,
      to: ['CLIENT@example.test', 'also@example.test'],
      version: secondDraft.version,
    });
    unknown = false;
    const sentFromSecond = await h.call<MailMessage>(
      alice,
      'POST',
      secondDraftPath + '/send',
      { version: ready.version },
      201,
    );
    assert.equal(sentFromSecond.state, 'sent');
    assert.equal(drafts.at(-1)?.mailbox, secondMailbox);
    assert.equal(
      (
        await h.db.query<{ mailbox: string }[]>(
          'SELECT mailbox FROM mail_thread_keys WHERE thread_id=$1',
          [secondThread],
        )
      )[0].mailbox,
      secondMailbox,
    );
    await h.call(
      mgr,
      'GET',
      '/mail/threads?mailbox=invalid',
      undefined,
      400,
      'VALIDATION_ERROR',
    );

    // Composing starts a separate, author-only draft even for an existing subject.
    const compose = {
      mailbox: MAILBOX,
      to: ['client@example.test'],
      cc: ['cc@example.test'],
      subject: 'Same subject',
      body: 'Hello',
      replyContent: [
        { insert: 'Hello', attributes: { bold: true } },
        { insert: '\n' },
      ],
    };
    await h.call(other, 'POST', '/mail/drafts', compose, 403, 'AUTH_FORBIDDEN');
    await h.call(
      alice,
      'POST',
      '/mail/drafts',
      { ...compose, mailbox: secondMailbox },
      403,
      'AUTH_FORBIDDEN',
    );
    await h.call(
      alice,
      'POST',
      '/mail/drafts',
      { ...compose, to: ['invalid'] },
      400,
      'VALIDATION_ERROR',
    );
    const blankDraft = await h.call<MailMessage>(
      mgr,
      'POST',
      '/mail/drafts',
      { ...compose, mailbox: secondMailbox, to: [], subject: '' },
      201,
    );
    assert.equal(blankDraft.sender.email, secondMailbox);
    const blankDraftPath = '/mail/threads/' + blankDraft.threadId;
    await h.call(
      mgr,
      'DELETE',
      blankDraftPath + '/drafts/' + blankDraft.id,
      { version: blankDraft.version },
      200,
    );
    await h.call(mgr, 'GET', blankDraftPath, undefined, 404, 'NOT_FOUND');
    const fresh = await h.call<MailMessage>(
      alice,
      'POST',
      '/mail/drafts',
      compose,
      201,
    );
    assert.notEqual(fresh.threadId, thread.id);
    assert.equal(fresh.originalId, null);
    assert.deepEqual(fresh.replyContent, compose.replyContent);
    const freshThread = '/mail/threads/' + fresh.threadId;
    const freshDraft = freshThread + '/drafts/' + fresh.id;
    const getFresh = () =>
      h.call<MailThread & { messages: MailMessage[] }>(
        alice,
        'GET',
        freshThread,
      );
    assert.equal((await getFresh()).ownerId, alice.id);
    await h.call(mgr, 'GET', freshThread, undefined, 404, 'NOT_FOUND');
    await h.call(bob, 'GET', freshThread, undefined, 404, 'NOT_FOUND');
    const edited = await h.call<MailMessage>(alice, 'PUT', freshDraft, {
      version: fresh.version,
      to: ['next@example.test'],
      cc: compose.cc,
      subject: 'New trip',
      body: 'Hi',
    });
    assert.equal((await getFresh()).customerEmail, 'next@example.test');
    assert.equal((await getFresh()).subject, 'New trip');
    const beforeCompose = Number(sendCalls);
    const sendFresh = () =>
      h.call<MailMessage>(
        alice,
        'POST',
        freshDraft + '/send',
        { version: edited.version },
        201,
      );
    unknown = true;
    assert.equal((await sendFresh()).state, 'unknown');
    assert.equal((await sendFresh()).state, 'unknown');
    assert.equal(sendCalls, beforeCompose + 1);
    assert.equal(drafts.at(-1)?.parent, null);
    assert.deepEqual(drafts.at(-1)?.references, []);
    assert.deepEqual(drafts.at(-1)?.cc, [{ email: compose.cc[0] }]);
    unknown = false;
    const copy = {
      ...remote('new-sent'),
      sender: { email: MAILBOX },
      marker: fresh.id,
    };
    await h.db.transaction((m) => sync.ingest(m, copy, false));
    assert.equal((await getFresh()).messages.length, 1);
    assert.equal((await sendFresh()).state, 'sent');
    assert.equal(sendCalls, beforeCompose + 1);
    await h.db.transaction((m) =>
      sync.ingest(m, remote('new-inbound', [copy.internetId!]), true),
    );
    const answered = await getFresh();
    assert.equal(answered.messages.length, 2);
    assert.equal(answered.ownerId, alice.id);
    await h.call(bob, 'GET', freshThread, undefined, 404, 'NOT_FOUND');

    // Reopening a reply must compare against the original To, not the last saved To.
    const openChanged = () =>
      h.call<MailMessage>(
        alice,
        'POST',
        freshThread + '/messages/' + fresh.id + '/reply',
        undefined,
        201,
      );
    const changed = await openChanged();
    const changedPath = freshThread + '/drafts/' + changed.id;
    const changedBody = await h.call<MailMessage>(alice, 'PUT', changedPath, {
      version: changed.version,
      to: ['another@example.test'],
      cc: ['next@example.test'],
      body: compose.body,
      replyContent: compose.replyContent,
      subject: 'Private booking',
    });
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(pdf)]), 'booking.pdf');
    const withPdf = await h.call<MailMessage>(
      alice,
      'POST',
      changedPath + '/attachments',
      form,
      201,
    );
    const priorCalls = Number(sendCalls);
    const priorDrafts = drafts.length;
    const sendPath = changedPath + '/send';
    await h.call(
      alice,
      'POST',
      sendPath,
      { version: withPdf.version },
      409,
      'CONFLICT',
    );
    assert.deepEqual((await openChanged()).recipients, changedBody.recipients);
    await h.call(
      alice,
      'POST',
      sendPath,
      { version: changedBody.version, asNew: true },
      409,
      'CONFLICT',
    );
    await h.call(
      bob,
      'POST',
      sendPath,
      { version: withPdf.version, asNew: true },
      404,
      'NOT_FOUND',
    );
    assert.equal(drafts.length, priorDrafts);
    assert.equal(sendCalls, priorCalls);
    const oldKey =
      'private/dev/email/' +
      fresh.threadId +
      '/' +
      withPdf.attachments[0].id +
      '.bin';
    const beforeRead = storage.openPrivateObject.bind(storage);
    storage.openPrivateObject = async (key, url, size) => {
      assert.equal(key, oldKey);
      assert.equal(size, pdf.length);
      return (await fetch(url)).body!;
    };
    const deliverNew = { version: withPdf.version, asNew: true };
    const putMail = storage.putMail.bind(storage);
    storage.putMail = async (...args) => {
      await putMail(...args);
      throw new Error('simulated copy failure');
    };
    const objectCount = objects.size;
    await h.call(alice, 'POST', sendPath, deliverNew, 409, 'CONFLICT');
    assert.equal((await openChanged()).id, changed.id);
    assert.equal(objects.size, objectCount);
    assert.equal(drafts.length, priorDrafts);
    storage.putMail = putMail;
    const separateMail = await h.call<MailMessage>(
      alice,
      'POST',
      sendPath,
      deliverNew,
      201,
    );
    storage.openPrivateObject = beforeRead;
    assert.notEqual(separateMail.threadId, fresh.threadId);
    assert.equal(separateMail.originalId, null);
    assert.equal(separateMail.state, 'sent');
    assert.deepEqual(separateMail.refs, []);
    assert.deepEqual(separateMail.attachments, withPdf.attachments);
    assert.deepEqual(uploads.get('booking.pdf'), pdf);
    assert.deepEqual(
      objects.get(oldKey.replace(fresh.threadId, separateMail.threadId)),
      pdf,
    );
    const outbound = drafts.at(-1)!;
    assert.equal(outbound.parent, null);
    assert.deepEqual(outbound.references, []);
    assert.equal(outbound.subject, changedBody.subject);
    assert.equal(outbound.body, compose.body);
    assert.deepEqual(outbound.replyContent, compose.replyContent);
    assert.deepEqual(outbound.to, changedBody.recipients);
    assert.deepEqual(outbound.cc, changedBody.cc);
    await h.call(alice, 'POST', sendPath, deliverNew, 404, 'NOT_FOUND');
    assert.equal(sendCalls, priorCalls + 1);
    await h.db.transaction((m) =>
      sync.ingest(
        m,
        {
          ...remote('separate-inbound', [separateMail.internetId!]),
          sender: { email: 'another@example.test' },
          replyTo: [],
        },
        true,
      ),
    );
    const splitDetail = await h.call<MailThread & { messages: MailMessage[] }>(
      alice,
      'GET',
      '/mail/threads/' + separateMail.threadId,
    );
    assert.equal(splitDetail.messages.length, 2);
    assert.equal(splitDetail.ownerId, alice.id);
    assert.equal(splitDetail.customerEmail, 'another@example.test');
    assert.equal((await getFresh()).messages.length, 2);

    // The mail switches are environment-only and share WhatsApp's administrator boundary.
    const { runtime } = await integration();
    assert.equal(runtime.sentSyncAvailable, true);
    assert.equal(runtime.sentSyncEnabled, true);
    await updateRuntime(
      admin,
      { version: runtime.version, sentSyncEnabled: null },
      400,
      'VALIDATION_ERROR',
    );
    await updateRuntime(
      mgr,
      { version: runtime.version, sentSyncEnabled: false },
      403,
      'AUTH_FORBIDDEN',
    );
    assert.equal(runtime.inboundEnabled, true);
    assert.equal(runtime.outboundEnabled, true);
    await h.call(
      mgr,
      'GET',
      '/mail/integration',
      undefined,
      403,
      'AUTH_FORBIDDEN',
    );
    await updateRuntime(
      mgr,
      { version: runtime.version, inboundEnabled: false },
      403,
      'AUTH_FORBIDDEN',
    );
    await updateRuntime(
      admin,
      { version: runtime.version, environment: 'prod', inboundEnabled: false },
      400,
      'VALIDATION_ERROR',
    );
    await updateRuntime(
      admin,
      { version: runtime.version },
      400,
      'VALIDATION_ERROR',
    );

    const heldInbound = remote('held-runtime-inbound', [a.internetId!]);
    const observedSent = {
      ...remote('observed-runtime-sent', [a.internetId!]),
      sender: { email: MAILBOX },
    };
    let sentReads = 0;
    let inboxReads = 0;
    let failInbox = false;
    let includeSent = false;
    const inboxCursors: (string | null)[] = [];
    provider.list = (folder, _start, _end, cursor) => {
      if (folder === '1') {
        sentReads++;
        return Promise.resolve({
          messages: includeSent ? [{ id: observedSent.providerId }] : [],
          hasMore: false,
        });
      }
      inboxReads++;
      inboxCursors.push(cursor ?? null);
      if (failInbox) return Promise.reject(new Error('synthetic sync failure'));
      if (!cursor)
        return Promise.resolve({
          messages: [],
          nextCursor: 'runtime-page-2',
          hasMore: true,
        });
      return Promise.resolve({
        messages: [{ id: heldInbound.providerId }],
        hasMore: false,
      });
    };
    let announceDownload!: () => void;
    let releaseInbound!: () => void;
    const downloaded = new Promise<void>((resolve) => {
      announceDownload = resolve;
    });
    const allowIngest = new Promise<void>((resolve) => {
      releaseInbound = resolve;
    });
    provider.message = async (id) => {
      if (id === observedSent.providerId) return observedSent;
      assert.equal(id, heldInbound.providerId);
      announceDownload();
      await allowIngest;
      return heldInbound;
    };
    await sync.poll();
    const progress = () =>
      h.db.query<{ cursor: string; startAt: Date; endAt: Date }[]>(
        `SELECT cursor,start_at AS "startAt",end_at AS "endAt" FROM mail_sync WHERE mailbox=$1 AND folder='2'`,
        [MAILBOX],
      );
    const beforePause = await progress();
    assert.equal(beforePause[0].cursor, 'runtime-page-2');
    const currentPoll = sync.poll();
    try {
      await Promise.race([
        downloaded,
        currentPoll.then(() =>
          assert.fail('Expected mail detail fetch before pausing'),
        ),
      ]);
      const paused = await updateRuntime(admin, {
        version: runtime.version,
        inboundEnabled: false,
      });
      assert.equal(paused.inboundEnabled, false);
      assert.equal(paused.outboundEnabled, true);
      await updateRuntime(
        admin,
        { version: runtime.version, outboundEnabled: false },
        409,
        'CONFLICT',
      );
      await updateRuntime(admin, {
        version: paused.version,
        outboundEnabled: false,
      });
    } finally {
      releaseInbound();
      await currentPoll;
    }
    assert.deepEqual(await progress(), beforePause);
    const countProviderMessage = async (providerId: string) =>
      (
        await h.db.query<{ count: number }[]>(
          'SELECT count(*)::int AS count FROM mail_messages WHERE provider_id=$1',
          [providerId],
        )
      )[0].count;
    assert.equal(await countProviderMessage(heldInbound.providerId), 0);
    includeSent = true;
    const priorSentReads = sentReads;
    const priorInboxReads = inboxReads;
    await sync.poll();
    assert.equal(sentReads, priorSentReads + 1);
    assert.equal(inboxReads, priorInboxReads);
    assert.equal(await countProviderMessage(observedSent.providerId), 1);
    assert.deepEqual(await progress(), beforePause);
    const pausedStatus = await integration();
    const primary = pausedStatus.mailboxes.find(
      (row) => row.mailbox === MAILBOX,
    )!;
    assert.equal(primary.inbox.state, 'paused');
    assert.equal(primary.sent.state, 'running');
    assert(primary.sent.lastCompletedAt);

    const heldDraft = await h.call<MailMessage>(
      bob,
      'POST',
      `${inboxSource}/reply`,
      undefined,
      201,
    );
    const heldDraftPath = `${path}/drafts/${heldDraft.id}`;
    const savedWhilePaused = await h.call<MailMessage>(
      bob,
      'PUT',
      heldDraftPath,
      {
        ...draftInput,
        body: 'Draft saved while outbound is paused',
        version: heldDraft.version,
      },
    );
    const beforeSendCalls = sendCalls;
    await h.call(
      bob,
      'POST',
      `${heldDraftPath}/send`,
      { version: savedWhilePaused.version },
      409,
      'CONFLICT',
    );
    assert.equal(sendCalls, beforeSendCalls);
    const blocked = await h.call<{
      sendBlockedReason: string;
      canReply: boolean;
      messages: MailMessage[];
    }>(bob, 'GET', path);
    assert.equal(blocked.canReply, true);
    assert.equal(blocked.sendBlockedReason, 'send_paused');
    assert(
      blocked.messages.some(
        (message) =>
          message.id === heldDraft.id &&
          message.body === savedWhilePaused.body &&
          message.state === 'draft',
      ),
    );

    const resumed = await updateRuntime(admin, {
      version: pausedStatus.runtime.version,
      inboundEnabled: true,
    });
    assert.equal(resumed.outboundEnabled, false);
    failInbox = true;
    await sync.poll();
    const failedSync = (await integration()).mailboxes.find(
      (row) => row.mailbox === MAILBOX,
    )!;
    assert.equal(failedSync.inbox.state, 'error');
    assert(failedSync.inbox.lastErrorAt);
    failInbox = false;
    await sync.poll();
    assert.equal(inboxCursors.at(-1), 'runtime-page-2');
    assert.equal(await countProviderMessage(heldInbound.providerId), 1);
    assert.equal(
      (await integration()).mailboxes.find((row) => row.mailbox === MAILBOX)
        ?.inbox.state,
      'running',
    );
    const sending = await updateRuntime(admin, {
      version: resumed.version,
      outboundEnabled: true,
    });

    // Pause while the provider is returning a sent reply, before its first write.
    const heldSent = {
      ...remote('held-runtime-sent', [a.internetId!]),
      sender: { email: MAILBOX },
    };
    const sentProgress = () =>
      h.db.query<{ cursor: string; start_at: Date; end_at: Date }[]>(
        "SELECT cursor,start_at,end_at FROM mail_sync WHERE mailbox=$1 AND folder='1'",
        [MAILBOX],
      );
    await h.db.query(
      "UPDATE mail_sync SET cursor='sent-next',end_at=now() WHERE mailbox=$1 AND folder='1'",
      [MAILBOX],
    );
    const savedProgress = await sentProgress();
    const sentCursors: (string | null)[] = [];
    provider.list = (folder, _start, _end, cursor) => {
      if (folder === '1') {
        sentCursors.push(cursor ?? null);
        return Promise.resolve({
          messages: [{ id: heldSent.providerId }],
          hasMore: false,
        });
      }
      inboxReads++;
      return Promise.resolve({ messages: [], hasMore: false });
    };
    provider.message = async (id) => {
      assert.equal(id, heldSent.providerId);
      await updateRuntime(admin, {
        version: sending.version,
        sentSyncEnabled: false,
      });
      return heldSent;
    };
    await sync.poll();
    const sentPaused = await integration();
    assert.equal(sentPaused.runtime.sentSyncEnabled, false);
    assert.equal(sentPaused.runtime.inboundEnabled, true);
    assert.equal(sentPaused.runtime.outboundEnabled, true);
    assert.equal(
      sentPaused.mailboxes.find((row) => row.mailbox === MAILBOX)?.sent.state,
      'paused',
    );
    const inboxBefore = inboxReads;
    await sync.poll();
    assert(inboxReads > inboxBefore);
    assert.deepEqual(sentCursors, ['sent-next']);
    assert.deepEqual(await sentProgress(), savedProgress);
    assert.equal(await countProviderMessage(heldSent.providerId), 0);
    await updateRuntime(
      admin,
      { version: sending.version, sentSyncEnabled: true },
      409,
      'CONFLICT',
    );
    const afterResume = await h.call<MailMessage>(
      bob,
      'POST',
      `${heldDraftPath}/send`,
      { version: savedWhilePaused.version },
      201,
    );
    assert.equal(afterResume.state, 'sent');
    await updateRuntime(admin, {
      version: sentPaused.runtime.version,
      sentSyncEnabled: true,
    });
    provider.message = () => Promise.resolve(heldSent);
    await sync.poll();
    assert.deepEqual(sentCursors, ['sent-next', 'sent-next']);
    await sync.poll();
    assert.equal(await countProviderMessage(heldSent.providerId), 1);
    assert.equal(
      (await integration()).mailboxes.find((row) => row.mailbox === MAILBOX)
        ?.sent.state,
      'running',
    );
    // The provider filters by original receipt time even after a folder move.
    let now = Date.now() + 600_000;
    const clock = mock.method(Date, 'now', () => now);
    try {
      const moved = remote('moved-from-junk', [a.internetId!]);
      let returnedToInbox = false;
      let retryPage = true;
      let expiredCursor = false;
      const pages: (string | null)[] = [];
      const downloads: string[] = [];
      const ends: number[] = [];
      provider.list = (folder, start, end, cursor, size) => {
        if (folder === '1' || size !== 100)
          return Promise.resolve({ messages: [], hasMore: false });
        assert.equal(start.toISOString(), '2026-11-26T00:00:00.000Z');
        assert(moved.occurredAt < end);
        pages.push(cursor ?? null);
        ends.push(end.getTime());
        if (!returnedToInbox)
          return Promise.resolve({ messages: [], hasMore: false });
        if (!cursor)
          return Promise.resolve({
            messages: [{ id: a.providerId }],
            hasMore: true,
            nextCursor: 'older-2',
          });
        assert.equal(cursor, 'older-2');
        if (expiredCursor) {
          expiredCursor = false;
          return Promise.reject(new AliMailError(400));
        }
        if (retryPage) {
          retryPage = false;
          return Promise.reject(new Error('temporary list failure'));
        }
        return Promise.resolve({
          messages: [{ id: moved.providerId }, { id: moved.providerId }],
          hasMore: false,
        });
      };
      provider.message = (id) => {
        downloads.push(id);
        assert.equal(id, moved.providerId);
        return Promise.resolve(moved);
      };
      await sync.poll();
      assert.deepEqual(pages, [null]);
      returnedToInbox = true;
      now += 299_999;
      await sync.poll();
      assert.equal(await countProviderMessage(moved.providerId), 0);
      assert.deepEqual(pages, [null]);
      now++;
      await sync.poll();
      await sync.poll();
      await sync.poll();
      assert.deepEqual(pages, [null, null, 'older-2', 'older-2']);
      assert.equal(ends[1], ends[2]);
      assert.equal(ends[2], ends[3]);
      const [recovered] = await h.db.query<
        { thread_id: string; occurred_at: Date }[]
      >(
        'SELECT thread_id,occurred_at FROM mail_messages WHERE provider_id=$1',
        [moved.providerId],
      );
      assert.equal(
        recovered.thread_id,
        (
          await h.db.query<{ thread_id: string }[]>(
            'SELECT thread_id FROM mail_messages WHERE provider_id=$1',
            [a.providerId],
          )
        )[0].thread_id,
      );
      assert.equal(
        recovered.occurred_at.toISOString(),
        moved.occurredAt.toISOString(),
      );
      now += 300_000;
      await sync.poll();
      await sync.poll();
      assert.equal(await countProviderMessage(moved.providerId), 1);
      await h.db.query(
        'UPDATE mail_messages SET deleted_at=now() WHERE provider_id=$1',
        [moved.providerId],
      );
      now += 300_000;
      await sync.poll();
      await sync.poll();
      now += 300_000;
      expiredCursor = true;
      for (let tick = 0; tick < 4; tick++) await sync.poll();
      assert.deepEqual(pages.slice(-4), [null, 'older-2', null, 'older-2']);
      assert.deepEqual(downloads, [moved.providerId]);
      assert.equal(
        (
          await h.db.query<{ count: number }[]>(
            'SELECT count(*)::int AS count FROM mail_messages WHERE provider_id=$1 AND deleted_at IS NULL',
            [moved.providerId],
          )
        )[0].count,
        0,
      );
    } finally {
      clock.mock.restore();
    }
    console.log(
      'Mail inbox isolated PostgreSQL upgrade, runtime switches, sync, role scope, MIME attachments, draft concurrency, reply reconciliation, customer notes, inquiry transfer and permanent ledger lock passed.',
      h.requests,
      'HTTP checks.',
    );
  } finally {
    await h.close();
  }
}
void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
