/** Disposable Postgres. No real OSS or WhatsApp sends. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Server } from 'node:http';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { MAX_DOCUMENT_BYTES } from '../src/media/media.document-format';
import { MediaStorage } from '../src/media/media.storage';
import { WhatsappDocuments } from '../src/media/media.whatsapp-documents';
import type { MediaService } from '../src/media/media.service';
import { AddWhatsappDocuments1796256007000 } from '../src/migrations/1796256007000-AddWhatsappDocuments';
import { PreserveWhatsappActors1796256045000 } from '../src/migrations/1796256045000-PreserveWhatsappActors';
import { WhatsappEvents } from '../src/whatsapp/whatsapp.events';
import { WhatsappProvider } from '../src/whatsapp/whatsapp.provider';
import { WhatsappService } from '../src/whatsapp/whatsapp.service';
import {
  ChatMessage,
  Conversation,
  ConversationListItem,
} from '../src/whatsapp/whatsapp.types';
import { Actor, IsolationHarness, Page } from './business-isolation.harness';

const h = new IsolationHarness({
  WHATSAPP_CHAT_ENABLED: 'true',
  WHATSAPP_CHAT_WORKER_ENABLED: 'false',
  WHATSAPP_CHAT_RECEIVE_MODE: 'http',
  WHATSAPP_CHAT_SEND_ENABLED: 'true',
  WHATSAPP_CHAT_ENVIRONMENT: 'test',
  WHATSAPP_CHAT_TEST_RECIPIENTS: 'ZZ.doctest,ZZ.othertest',
  WHATSAPP_CHAT_SPACE_ID: 'test-space',
  WHATSAPP_CHAT_WABA_ID: 'test-waba',
  WHATSAPP_CHAT_PHONE: '0000000000',
  WHATSAPP_CHAT_HTTP_TOKEN: 'synthetic-documents-http-token-not-production',
  OSS_MEDIA_ENABLED: 'false',
});
type Draft = {
  id: string;
  fileName: string;
  sizeBytes: number;
  expiresAt: string;
};
type Batch = { messages: ChatMessage[] };

async function main() {
  await h.start();
  await h.db.transaction(async (tx) => {
    assert(tx.queryRunner);
    await new PreserveWhatsappActors1796256045000().down(tx.queryRunner);
    await new AddWhatsappDocuments1796256007000().down(tx.queryRunner);
    await tx.query('DELETE FROM migrations WHERE name IN ($1, $2)', [
      PreserveWhatsappActors1796256045000.name,
      AddWhatsappDocuments1796256007000.name,
    ]);
  });
  const manager = await h.actor('website', 'BUSINESS_MANAGER');
  const planner = await h.actor('website', 'COORDINATOR');
  const events = h.get(WhatsappEvents);
  for (const from of ['ZZ.doctest', 'ZZ.othertest']) {
    await events.receive(
      {
        MessageId: from,
        From: from,
        To: '0000000000',
        Type: 'TEXT',
        Message: from,
        Timestamp: Date.now(),
      },
      'inbound',
    );
    assert.equal(await events.processOne(), true);
  }
  // The previous version can write/read ordinary messages before the additive migration.
  assert.equal(
    (
      await h.call<Page<Conversation>>(
        manager,
        'GET',
        '/whatsapp/conversations',
      )
    ).total,
    2,
  );
  assert.equal((await h.db.runMigrations()).length, 2);
  assert.equal((await h.db.runMigrations()).length, 0);
  const chats = await h.call<Page<Conversation>>(
    manager,
    'GET',
    '/whatsapp/conversations',
  );
  assert.equal(chats.total, 2);
  const id = chats.list.find((row) => row.bsuid === 'ZZ.doctest')!.id;
  const otherId = chats.list.find((row) => row.id !== id)!.id;
  const listItem = async (conversationId: string) => {
    const { list } = await h.call<Page<ConversationListItem>>(
      manager,
      'GET',
      '/whatsapp/conversations',
    );
    const row = list.find((item) => item.id === conversationId);
    assert(row);
    return row;
  };
  const path = '/whatsapp/conversations/' + id;
  const config = h.get(ConfigService);
  config.set('OSS_MEDIA_ENABLED', 'true');
  config.set('OSS_WHATSAPP_DOCUMENTS_ENABLED', 'true');
  config.set('OSS_MEDIA_ENVIRONMENT', 'dev');
  config.set('OSS_MEDIA_SOCKET', '/synthetic.sock');
  const objects = new Map<string, Buffer>();
  const storage = h.get(MediaStorage);
  storage.putDocument = (key, bytes) => {
    objects.set(key, bytes);
    return Promise.resolve({ etag: 'synthetic' });
  };
  storage.remove = (keys) => {
    keys.forEach((key) => objects.delete(key));
    return Promise.resolve({ deleted: true });
  };
  storage.signDocument = (key, purpose) => {
    assert(objects.has(key));
    return Promise.resolve({
      url:
        purpose === 'download'
          ? 'https://synthetic.example.test/' + purpose + '/' + key
          : 'https://sunrise-travelops-media.oss-cn-hangzhou.aliyuncs.com/' +
            key +
            '?synthetic-signature=1',
    });
  };
  const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
  const upload = (
    file = pdf,
    name = '行程.PDF',
    code = 201,
    who: Actor = manager,
  ) => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(file)]), name);
    return h.call<Draft>(
      who,
      'POST',
      path + '/documents',
      form,
      code,
      code === 400
        ? 'VALIDATION_ERROR'
        : code === 413
          ? 'PAYLOAD_TOO_LARGE'
          : 'SUCCESS',
    );
  };
  await upload(pdf, 'trip.DOCX', 400);
  await upload(pdf, 'trip.doc', 400);
  await upload(Buffer.from('plain text'), 'spoof.pdf', 400);
  await upload(Buffer.alloc(MAX_DOCUMENT_BYTES + 1), 'oversize.pdf', 413);
  const draft = await upload();
  const root = await h.actor('headquarters', 'ROOT', null, undefined, 'mango');
  const catalog = () =>
    h.call<Page<ReturnType<MediaService['present']>>>(
      root,
      'GET',
      '/system/oss/resources?kind=pdf&state=ready',
    );
  assert.equal((await catalog()).total, 0);
  assert.equal(draft.fileName, '行程.PDF');
  assert.equal(draft.sizeBytes, pdf.length);
  assert(new Date(draft.expiresAt).getTime() > Date.now());
  const key = 'private/dev/whatsapp/' + id + '/' + draft.id + '.pdf';
  assert.deepEqual(objects.get(key), pdf);
  const request = {
    documentId: draft.id,
    clientRequestId: randomUUID(),
    textMessage: { clientRequestId: randomUUID(), text: '附上您的行程。' },
  };
  const send = path + '/document-messages';
  await h.call(
    manager,
    'POST',
    '/whatsapp/conversations/' + otherId + '/document-messages',
    request,
    404,
    'NOT_FOUND',
  );
  await h.call(planner, 'POST', send, request, 404, 'NOT_FOUND');
  const otherManager = await h.actor('website', 'BUSINESS_MANAGER');
  await h.call(otherManager, 'POST', send, request, 404, 'NOT_FOUND');
  await h.call(
    manager,
    'POST',
    send,
    {
      ...request,
      textMessage: {
        ...request.textMessage,
        clientRequestId: request.clientRequestId,
      },
    },
    400,
    'VALIDATION_ERROR',
  );
  const conflict = (
    await h.call<Page<ChatMessage>>(manager, 'GET', path + '/messages')
  ).list[0];
  assert.equal(conflict.text, 'ZZ.doctest');
  const setStoredType = (extension: string) =>
    h.db.query('UPDATE whatsapp_documents SET extension=$1 WHERE id=$2', [
      extension,
      draft.id,
    ]);
  await setStoredType('docx');
  await h.call(manager, 'POST', send, request, 400, 'VALIDATION_ERROR');
  await setStoredType('pdf');
  const { messages } = await h.call<Batch>(manager, 'POST', send, request, 201);
  assert.deepEqual(
    messages.map((m) => [m.kind, m.text, m.status]),
    [
      ['document', '', 'queued'],
      ['text', '附上您的行程。', 'queued'],
    ],
  );
  assert(!JSON.stringify(messages).includes('synthetic.example.test'));
  const withText = await listItem(id);
  assert.equal(withText.lastMessageMediaType, null);
  assert.equal(withText.lastMessageText, '附上您的行程。');
  const replay = await h.call<Batch>(manager, 'POST', send, request, 201);
  assert.deepEqual(
    replay.messages.map((m) => m.id),
    messages.map((m) => m.id),
  );
  await h.call(
    manager,
    'POST',
    send,
    { ...request, textMessage: { ...request.textMessage, text: 'changed' } },
    409,
    'CONFLICT',
  );
  await h.call(
    manager,
    'POST',
    send,
    { documentId: draft.id, clientRequestId: randomUUID() },
    409,
    'CONFLICT',
  );
  const download = path + '/messages/' + messages[0].id + '/document-download';
  await h.call(
    root,
    'DELETE',
    '/system/oss/resources/' + draft.id + '?version=1',
    undefined,
    409,
    'CONFLICT',
  );
  assert.match(
    (await h.call<{ url: string }>(otherManager, 'GET', download)).url,
    /\/download\/private\/dev\/whatsapp\//,
  );
  await h.call(planner, 'GET', download, undefined, 404, 'NOT_FOUND');
  const abandoned = await upload(pdf, 'abandoned.pdf');
  await h.db.query(
    "UPDATE whatsapp_documents SET uploaded_at=now()-interval '25 hours' WHERE id=ANY($1::uuid[])",
    [[abandoned.id, draft.id]],
  );
  await h.call(
    manager,
    'POST',
    send,
    { documentId: abandoned.id, clientRequestId: randomUUID() },
    404,
    'NOT_FOUND',
  );
  const service = h.get(WhatsappDocuments);
  assert.equal(await service.cleanupExpiredDraft(), true);
  assert.equal(await service.cleanupExpiredDraft(), false);
  assert.deepEqual([...objects.keys()], [key]);
  const provider = h.get(WhatsappProvider);
  const order: string[] = [];
  const http = h.get(HttpAdapterHost).httpAdapter.getHttpServer() as Server;
  const address = http.address();
  assert(address && typeof address !== 'string');
  const originalFetch = globalThis.fetch;
  let storageReads = 0;
  globalThis.fetch = (input, options) => {
    const url =
      input instanceof URL
        ? input
        : typeof input === 'string'
          ? new URL(input)
          : new URL(input.url);
    if (
      url.hostname === 'sunrise-travelops-media.oss-cn-hangzhou.aliyuncs.com'
    ) {
      storageReads++;
      assert.equal(url.pathname, '/' + key);
      assert.equal(options?.redirect, 'error');
      return Promise.resolve(
        new Response(new Uint8Array(pdf), {
          headers: {
            'content-length': String(pdf.length),
            'content-type': 'application/pdf',
          },
        }),
      );
    }
    return originalFetch(input, options);
  };
  provider.send = async (
    _a,
    _recipient,
    text,
    _task,
    _reaction,
    _reply,
    _image,
    document,
  ) => {
    order.push(document?.fileName ?? text);
    if (document) {
      const providerUrl = new URL(document.link);
      assert(document.link.length < 200);
      assert.equal(providerUrl.origin, 'https://api-dev.sunrisevacation.cn');
      assert(providerUrl.pathname.endsWith('/file.pdf'));
      assert(!document.link.includes('aliyuncs.com'));
      const route = 'http://127.0.0.1:' + address.port + providerUrl.pathname;
      const head = await fetch(route, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('content-length'), String(pdf.length));
      assert.equal(head.headers.get('content-type'), 'application/pdf');
      assert.equal(storageReads, 0);
      const get = await fetch(route);
      assert.equal(get.status, 200);
      assert.equal(get.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(Buffer.from(await get.arrayBuffer()), pdf);
      assert.equal(storageReads, 1);
      assert.equal(
        (await fetch(route.replace(messages[0].id, randomUUID()))).status,
        404,
      );
      const tampered = await fetch(route.replace('/file.pdf', '/file.docx'));
      assert.equal(tampered.status, 404);
      assert(!(await tampered.text()).includes(providerUrl.pathname));
      const clock = Date.now;
      try {
        Date.now = () => clock() + 16 * 60_000;
        assert.equal((await fetch(route)).status, 404);
      } finally {
        Date.now = clock;
      }
      assert.equal(storageReads, 1);
      return {
        status: 'failed',
        errorCode: 'SYNTHETIC_FAILURE',
      };
    }
    return {
      status: 'accepted',
      providerId: 'synthetic-text-sent',
    };
  };
  try {
    assert.equal(await h.get(WhatsappService).dispatchOne(), true);
    assert.equal(await h.get(WhatsappService).dispatchOne(), true);
    const previewPath =
      path + '/messages/' + messages[0].id + '/document-preview';
    const preview = await fetch(h.url + previewPath, {
      headers: { authorization: 'Bearer ' + manager.token },
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'application/pdf');
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), pdf);
    await h.call(
      manager,
      'GET',
      previewPath.replace(id, otherId),
      undefined,
      404,
      'NOT_FOUND',
    );
    await h.call(
      manager,
      'GET',
      previewPath.replace(messages[0].id, messages[1].id),
      undefined,
      404,
      'NOT_FOUND',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(order, ['行程.PDF', '附上您的行程。']);
  await setStoredType('doc');
  await h.call(
    manager,
    'POST',
    path + '/messages/' + messages[0].id + '/retry',
    { clientRequestId: randomUUID() },
    400,
    'VALIDATION_ERROR',
  );
  await setStoredType('pdf');
  const retried = await h.call<ChatMessage>(
    manager,
    'POST',
    path + '/messages/' + messages[0].id + '/retry',
    { clientRequestId: randomUUID() },
    201,
  );
  assert.equal(retried.kind, 'document');
  assert.equal(retried.attachment?.documentId, draft.id);
  const pdfRow = await listItem(id);
  assert.equal(pdfRow.lastMessageMediaType, 'pdf');
  assert.equal(pdfRow.lastMessageText, draft.fileName);
  const files = await catalog();
  assert.equal(files.total, 1);
  const [file] = files.list;
  assert.equal(file.id, draft.id);
  assert.equal(file.name, draft.fileName);
  assert.equal(file.source, 'upload');
  assert.equal(file.referenceCount, 2);
  assert.deepEqual(file.documentMessage, {
    conversationId: id,
    messageId: retried.id,
  });
  assert.equal(file.originalUrl, null);
  assert.equal(await service.cleanupExpiredDraft(), false);
  await checkDeletedSender(manager, planner, path, (who) =>
    upload(pdf, 'history.pdf', 201, who),
  );
  // An unused draft also used to prevent deleting a disabled account.
  const unused = await upload(pdf, 'unused.pdf', 201, otherManager);
  await h.db.query("UPDATE users SET status='disabled' WHERE id=$1", [
    otherManager.id,
  ]);
  await h.call(root, 'DELETE', '/users/' + otherManager.id, undefined, 204);
  assert.deepEqual(
    await h.db.query(
      'SELECT actor_identity_id FROM whatsapp_documents WHERE id=$1',
      [unused.id],
    ),
    [{ actor_identity_id: otherManager.identityId }],
  );
  // Incoming media and mobile echoes use provider metadata at the top level.
  const timestamp = Date.now();
  for (const [mobile, type, mimeType, expected] of [
    [false, 'IMAGE', 'image/jpeg', 'image'],
    [true, 'DOCUMENT', 'application/pdf', 'pdf'],
    [false, 'DOCUMENT', 'application/msword', null],
    [false, 'DOCUMENT', 'application/pdf', 'pdf'],
  ] as const) {
    await events.receive(
      {
        MessageId: randomUUID(),
        NoticeType: mobile ? 'echos' : 'inbound',
        From: mobile ? '0000000000' : 'ZZ.othertest',
        To: mobile ? 'ZZ.othertest' : '0000000000',
        Type: type,
        Message: { mimeType },
        Timestamp: timestamp,
      },
      'inbound',
    );
    assert.equal(await events.processOne(), true);
    assert.equal((await listItem(otherId)).lastMessageMediaType, expected);
  }
  console.log(
    'WhatsApp documents: upgrade, authorization, drafts, idempotency, private links, outbox and deleted sender history; ' +
      h.requests +
      ' HTTP requests',
  );
}

async function checkDeletedSender(
  manager: Actor,
  receiver: Actor,
  path: string,
  upload: (who: Actor) => Promise<Draft>,
) {
  const username = 'former_coordinator';
  const sender = await h.actor(
    'website',
    'COORDINATOR',
    'both',
    undefined,
    username,
  );
  const assign = async (ownerId: string) => {
    const { version } = await h.call<Conversation>(manager, 'GET', path);
    await h.call(manager, 'POST', path + '/assign', {
      ownerId,
      version,
      reason: 'Handover',
    });
  };
  await assign(sender.id);
  const migration = new PreserveWhatsappActors1796256045000();
  await h.db.transaction(async (tx) => {
    assert(tx.queryRunner);
    await migration.down(tx.queryRunner);
    await tx.query('DELETE FROM migrations WHERE name=$1', [
      migration.constructor.name,
    ]);
  });
  const draft = await upload(sender);
  const { messages } = await h.call<Batch>(
    sender,
    'POST',
    path + '/document-messages',
    {
      documentId: draft.id,
      clientRequestId: randomUUID(),
      textMessage: { clientRequestId: randomUUID(), text: 'Historical reply' },
    },
    201,
  );
  assert.equal((await h.db.runMigrations()).length, 1);
  assert.equal((await h.db.runMigrations()).length, 0);
  await assign(receiver.id);
  const [inquiry] = await h.db.query<{ id: string }[]>(
    `INSERT INTO website_inquiries(id,code,business_unit,customer_name,planned_days,requirements,owner_id,owner,status)
     VALUES(gen_random_uuid(),'HISTORY','website','Test',1,'Test',$1,'Owner','new') RETURNING id`,
    [sender.id],
  );
  const remove = '/users/' + sender.id;
  await h.call(
    manager,
    'DELETE',
    remove,
    undefined,
    409,
    'INQUIRY_OWNER_INVALID',
  );
  await h.call(sender, 'GET', '/auth/me');
  await h.call(
    manager,
    'POST',
    '/website/inquiries/' + inquiry.id + '/transfer',
    { ownerId: receiver.id, version: 1, reason: 'Handover' },
    201,
  );
  await h.call(manager, 'DELETE', remove, undefined, 204);
  await assert.rejects(
    h.db.query(
      `INSERT INTO whatsapp_documents(id,conversation_id,actor_identity_id,file_name,extension,mime_type,size_bytes,state)
       SELECT gen_random_uuid(),conversation_id,actor_identity_id,file_name,extension,mime_type,size_bytes,'uploading'
       FROM whatsapp_documents WHERE id=$1`,
      [draft.id],
    ),
    { code: '23503' },
  );
  await h.call(sender, 'GET', '/auth/me', undefined, 401, 'AUTH_TOKEN_INVALID');
  await h.call(
    undefined,
    'POST',
    '/auth/login',
    {
      username,
      password: 'isolation-fixture-password',
      scope: 'website',
    },
    401,
    'AUTH_INVALID_CREDENTIALS',
  );
  assert.equal(
    (await h.call<Page>(manager, 'GET', '/users?keyword=' + username)).total,
    0,
  );
  const replacement = await h.actor(
    'website',
    'COORDINATOR',
    'both',
    undefined,
    username,
  );
  assert.notEqual(replacement.id, sender.id);
  assert.notEqual(replacement.identityId, sender.identityId);
  await h.db.query("UPDATE users SET nickname='Replacement' WHERE id=$1", [
    replacement.id,
  ]);
  await h.call(replacement, 'GET', path, undefined, 404, 'NOT_FOUND');
  assert.equal(
    (await h.call<Conversation>(receiver, 'GET', path)).ownerId,
    receiver.id,
  );
  const history = await h.call<Page<ChatMessage & { actorName: string }>>(
    receiver,
    'GET',
    path + '/messages',
  );
  for (const message of messages) {
    const saved = history.list.find((row) => row.id === message.id);
    assert.equal(saved?.actorId, sender.id);
    assert.equal(saved.actorIdentityId, sender.identityId);
    assert.equal(saved.actorName, username);
  }
  await h.call(
    receiver,
    'GET',
    path + '/messages/' + messages[0].id + '/document-download',
  );
  assert.deepEqual(
    await h.db.query(
      `SELECT a.id,a.user_id,a.scope FROM whatsapp_documents d
     JOIN whatsapp_actor_identities a ON a.id=d.actor_identity_id WHERE d.id=$1`,
      [draft.id],
    ),
    [{ id: sender.identityId, user_id: sender.id, scope: 'website' }],
  );
  await assert.rejects(
    h.db.transaction(async (tx) => {
      assert(tx.queryRunner);
      await migration.down(tx.queryRunner);
    }),
    { code: '23503' },
  );
}

void main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => h.close());
