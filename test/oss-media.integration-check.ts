/** Isolated database + synthetic media; no cloud writes or customer sends. */
import { SoftDeleteWebsiteVehicles1796256057000 } from '../src/migrations/1796256057000-SoftDeleteWebsiteVehicles';
import { MailVehiclePdfs1796256056000 } from '../src/migrations/1796256056000-MailVehiclePdfs';
import { MAILBOX, MailMessage } from '../src/mail/mail.types';
import { MailSync } from '../src/mail/mail.sync';
import { AliMailProvider } from '../src/mail/alimail.provider';
import { IndependentWebsiteVehicles1796256055000 } from '../src/migrations/1796256055000-IndependentWebsiteVehicles';
import type { VehicleGallery } from '../src/media/vehicle-gallery';
import { WebsiteVehiclePhotos1796256054000 } from '../src/migrations/1796256054000-WebsiteVehiclePhotos';
import assert from 'node:assert/strict';
import { AddOssMedia1796256004000 } from '../src/migrations/1796256004000-AddOssMedia';
import { randomBytes, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { ConfigService } from '@nestjs/config';
import { IsolationHarness, Page } from './business-isolation.harness';
import { WhatsappEvents } from '../src/whatsapp/whatsapp.events';
import { WhatsappProvider } from '../src/whatsapp/whatsapp.provider';
import { WhatsappService } from '../src/whatsapp/whatsapp.service';
import { Conversation, ChatMessage } from '../src/whatsapp/whatsapp.types';
import { MediaService } from '../src/media/media.service';
import { MediaStorage } from '../src/media/media.storage';
import {
  MAX_IMAGE_BYTES,
  PROVIDER_MEDIA_ORIGIN,
} from '../src/media/media.images';

const h = new IsolationHarness(
  {
    WHATSAPP_CHAT_ENABLED: 'true',
    WHATSAPP_CHAT_WORKER_ENABLED: 'false',
    WHATSAPP_CHAT_RECEIVE_MODE: 'http',
    WHATSAPP_CHAT_SEND_ENABLED: 'true',
    WHATSAPP_CHAT_ENVIRONMENT: 'test',
    WHATSAPP_CHAT_TEST_RECIPIENTS: 'ZZ.synthetic',
    WHATSAPP_CHAT_SPACE_ID: 'test-space',
    WHATSAPP_CHAT_WABA_ID: 'test-waba',
    WHATSAPP_CHAT_PHONE: '0000000000',
    WHATSAPP_CHAT_HTTP_TOKEN: 'synthetic-media-http-token-not-production-0000',
    WHATSAPP_CHAT_SOURCE_TOKEN:
      'synthetic-media-source-token-not-production-0000',
    OSS_MEDIA_ENABLED: 'false',
  },
  { mail: true, operationAudit: true },
);
type Resource = {
  id: string;
  name: string;
  remark: string;
  version: number;
  environment: string;
  state: string;
  referenceCount: number;
  originalUrl: string;
  thumbnailUrl: string;
  objectKey: string;
  clickable: boolean;
  previewable: boolean;
  source: string;
  kind: string;
  size: number;
  mailThreadId?: string;
};
async function main() {
  const threadId = randomUUID();
  const messageId = randomUUID();
  const mailFileId = randomUUID();
  const mailKey = `private/dev/email/${threadId}/${mailFileId}.bin`;
  await h.start({
    from: 1796256029000,
    seed: async () => {
      await h.db.query(
        `INSERT INTO mail_threads(id,mailbox,subject,customer_email,has_inbound,last_at)
         VALUES($1,'office@example.test','OSS test','client@example.test',true,now())`,
        [threadId],
      );
      await h.db.query(
        `INSERT INTO mail_messages(id,thread_id,direction,state,subject,sender)
         VALUES($1,$2,'inbound','received','OSS test','{}')`,
        [messageId, threadId],
      );
      await h.db.query(
        `INSERT INTO mail_attachments(id,message_id,file_name,size_bytes,object_key,removed_at)
         SELECT id,$2,name,24,'private/' || environment || '/email/' || $3::uuid || '/' || id || '.bin',removed_at
         FROM (VALUES ($1::uuid,'Catalog-mail.JPEG','dev',NULL::timestamptz),
                      (gen_random_uuid(),'Catalog-mail-pending.jpeg',NULL,NULL),
                      (gen_random_uuid(),'Catalog-mail-cross-env.jpeg','prod',NULL),
                      (gen_random_uuid(),'Catalog-mail-removed.jpeg','dev',now())
         ) AS fixtures(id,name,environment,removed_at)`,
        [mailFileId, messageId, threadId],
      );
    },
  });
  // Rebuild the media table from legacy messages, then reapply its size migration.
  const runner = h.db.createQueryRunner();
  const pdfMigration = new MailVehiclePdfs1796256056000();
  const deletion = new SoftDeleteWebsiteVehicles1796256057000();
  await deletion.down(runner);
  await pdfMigration.down(runner);
  await new IndependentWebsiteVehicles1796256055000().down(runner);
  await new WebsiteVehiclePhotos1796256054000().down(runner);
  // The isolated legacy fixture predates trip cards. Restore the FK before testing media access.
  assert.deepEqual(await runner.query('SELECT 1 FROM trip_card_images'), []);
  await runner.query(
    'ALTER TABLE trip_card_images DROP CONSTRAINT trip_card_images_asset_id_fkey',
  );
  await new AddOssMedia1796256004000().down(runner);
  await runner.release();
  await h.db.query('DELETE FROM migrations WHERE name=ANY($1::text[])', [
    [
      'SoftDeleteWebsiteVehicles1796256057000',
      'MailVehiclePdfs1796256056000',
      'IndependentWebsiteVehicles1796256055000',
      'WebsiteVehiclePhotos1796256054000',
      'AddOssMedia1796256004000',
      'IncreaseOssManagementImageSize1796256030000',
      'IncreaseOssUploadImageSize1796256067000',
    ],
  ]);
  const root = await h.actor('headquarters', 'ROOT'),
    boss = await h.actor('headquarters', 'BOSS'),
    actor = await h.actor('website', 'BUSINESS_MANAGER');
  const events = h.get(WhatsappEvents);
  await events.receive(
    {
      MessageId: 'old-media',
      CustSpaceId: 'test-space',
      WabaId: 'test-waba',
      From: 'ZZ.synthetic',
      FromUserId: 'ZZ.synthetic',
      To: '0000000000',
      Type: 'IMAGE',
      Message: { fileUrl: PROVIDER_MEDIA_ORIGIN + '/synthetic.png' },
      Timestamp: Date.now(),
    },
    'inbound',
  );
  assert.equal(await events.processOne(), true);
  const ordinaryId = randomUUID();
  await h.db.query(
    "INSERT INTO resource_transports(id,code,name,seats,service_level,unit) VALUES($1,next_business_code('VEH'),'宇通38座',38,'standard','vehicleDay')",
    [ordinaryId],
  );
  assert.equal((await h.db.runMigrations()).length, 7);
  await h.db.query(
    'ALTER TABLE trip_card_images ADD FOREIGN KEY (asset_id) REFERENCES oss_resources(id)',
  );
  assert.equal((await h.db.runMigrations()).length, 0);
  const cid = (
    await h.call<Page<Conversation>>(actor, 'GET', '/whatsapp/conversations')
  ).list[0].id;
  const config = h.get(ConfigService);
  config.set('OSS_MEDIA_ENABLED', 'true');
  config.set('OSS_MEDIA_ENVIRONMENT', 'dev');
  config.set('OSS_MEDIA_SOCKET', '/synthetic.sock');
  config.set('OSS_MEDIA_PUBLIC_ORIGIN', 'https://media.example.test');
  const storage = h.get(MediaStorage);
  const written = new Map<string, Buffer>();
  storage.put = (key, bytes) => {
    written.set(key, bytes);
    return Promise.resolve({ etag: 'synthetic' });
  };
  storage.remove = (keys) => {
    keys.forEach((key) => written.delete(key));
    return Promise.resolve({ deleted: true });
  };
  const bytes = await sharp({
    create: { width: 800, height: 600, channels: 3, background: '#0088ff' },
  })
    .png()
    .toBuffer();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) =>
    typeof input === 'string' && input.startsWith(PROVIDER_MEDIA_ORIGIN)
      ? Promise.resolve(new Response(new Uint8Array(bytes)))
      : originalFetch(input, init);
  try {
    assert.equal(await h.get(MediaService).processOne(), true);
    assert.equal(await h.get(MediaService).processOne(), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const page = await h.call<Page<Resource>>(
    root,
    'GET',
    '/system/oss/resources',
  );
  assert.equal(page.total, 1);
  const archived = page.list[0];
  assert.equal(archived.state, 'ready');
  assert.equal(archived.referenceCount, 1);
  assert.match(archived.originalUrl, /\/dev\/whatsapp\//);
  assert.notEqual(archived.originalUrl, archived.thumbnailUrl);
  const messages = await h.call<Page<ChatMessage>>(
    actor,
    'GET',
    `/whatsapp/conversations/${cid}/messages`,
  );
  assert.equal(messages.total, 1);
  assert.equal(
    (messages.list[0].attachment?.media as Resource).id,
    archived.id,
  );
  await h.call(
    root,
    'DELETE',
    `/system/oss/resources/${archived.id}?version=${archived.version}`,
    undefined,
    409,
    'CONFLICT',
  );
  await h.call(
    boss,
    'GET',
    '/system/oss/resources',
    undefined,
    403,
    'AUTH_FORBIDDEN',
  );
  await h.call(
    actor,
    'GET',
    '/system/oss/resources',
    undefined,
    403,
    'AUTH_FORBIDDEN',
  );
  const upload = async (path: string, content = bytes, status = 201) => {
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(content)], { type: 'image/png' }),
      'synthetic.png',
    );
    return h.call<Resource>(
      path.startsWith('/system') ? root : actor,
      'POST',
      path,
      form,
      status,
      status === 413 ? 'PAYLOAD_TOO_LARGE' : 'SUCCESS',
    );
  };
  const draft = await upload(`/whatsapp/conversations/${cid}/images`);
  assert.equal(draft.objectKey, `dev/whatsapp/${draft.id}/original.png`);
  const request = {
    images: [{ clientRequestId: randomUUID(), mediaAssetId: draft.id }],
  };
  const {
    messages: [sent],
  } = await h.call<{ messages: ChatMessage[] }>(
    actor,
    'POST',
    `/whatsapp/conversations/${cid}/image-message-batches`,
    request,
    201,
  );
  assert.equal(sent.kind, 'image');
  assert.equal(sent.status, 'queued');
  assert.equal(
    (
      await h.call<{ messages: ChatMessage[] }>(
        actor,
        'POST',
        `/whatsapp/conversations/${cid}/image-message-batches`,
        request,
        201,
      )
    ).messages[0].id,
    sent.id,
  );
  await h.call(
    actor,
    'POST',
    `/whatsapp/conversations/${cid}/image-message-batches`,
    {
      ...request,
      textMessage: { clientRequestId: randomUUID(), text: 'changed' },
    },
    409,
    'CONFLICT',
  );
  const provider = h.get(WhatsappProvider);
  let sends = 0;
  provider.send = (...args) => {
    sends++;
    assert.equal(args[6]?.caption, '');
    assert.match(args[6].link, /^https:\/\/media.example.test\/dev\//);
    return Promise.resolve({
      status: 'failed',
      errorCode: 'SYNTHETIC_FAILURE',
    });
  };
  assert.equal(await h.get(WhatsappService).dispatchOne(), true);
  assert.equal(sends, 1);
  const retry = await h.call<ChatMessage>(
    actor,
    'POST',
    `/whatsapp/conversations/${cid}/messages/${sent.id}/retry`,
    { clientRequestId: randomUUID() },
    201,
  );
  assert.equal(retry.kind, 'image');
  assert.equal(retry.attachment?.mediaAssetId, draft.id);
  const free = await upload('/system/oss/resources');
  const uploadPrefix = `dev/upload/${free.id}/`;
  assert.equal(free.objectKey, `${uploadPrefix}original.png`);
  assert.equal(
    free.originalUrl,
    `https://media.example.test/${free.objectKey}`,
  );
  assert.equal(
    free.thumbnailUrl,
    `https://media.example.test/${uploadPrefix}thumbnail.webp`,
  );
  assert(written.has(free.objectKey));
  assert(written.has(`${uploadPrefix}thumbnail.webp`));
  const edited = await h.call<Resource>(
    root,
    'PUT',
    `/system/oss/resources/${free.id}`,
    { name: 'Renamed', remark: 'test', version: free.version },
  );
  assert.equal(edited.version, free.version + 1);
  await h.call(
    root,
    'PUT',
    `/system/oss/resources/${free.id}`,
    { name: 'stale', version: free.version },
    409,
    'CONFLICT',
  );
  await h.call(
    root,
    'DELETE',
    `/system/oss/resources/${free.id}?version=${edited.version}`,
  );
  assert(!written.has(free.objectKey));
  assert(!written.has(`${uploadPrefix}thumbnail.webp`));
  await h.call(
    root,
    'GET',
    `/system/oss/resources/${free.id}`,
    undefined,
    404,
    'NOT_FOUND',
  );
  const [prod] = await h.db.query<{ id: string }[]>(
    "INSERT INTO oss_resources(environment,name,kind,source) VALUES('prod','invisible','image','management') RETURNING id",
  );
  await h.call(
    root,
    'GET',
    `/system/oss/resources/${prod.id}`,
    undefined,
    404,
    'NOT_FOUND',
  );
  await h.call(
    root,
    'DELETE',
    `/system/oss/resources/${prod.id}?version=1`,
    undefined,
    404,
    'NOT_FOUND',
  );
  const invalid = new FormData();
  invalid.append(
    'file',
    new Blob(['<html>bad</html>'], { type: 'image/png' }),
    'bad.png',
  );
  await h.call(
    root,
    'POST',
    '/system/oss/resources',
    invalid,
    400,
    'VALIDATION_ERROR',
  );
  const chat = `/whatsapp/conversations/${cid}`;
  const batchPath = `${chat}/image-message-batches`;
  const batchForm = new FormData();
  for (const content of [bytes, Buffer.from('invalid'), bytes])
    batchForm.append(
      'files',
      new Blob([new Uint8Array(content)], { type: 'image/png' }),
      'batch.png',
    );
  const uploaded = await h.call<{ ok: boolean; value: Resource }[]>(
    actor,
    'POST',
    chat + '/images/batch',
    batchForm,
    201,
  );
  assert.deepEqual(
    uploaded.map((row) => row.ok),
    [true, false, true],
  );
  const first = uploaded[0].value,
    second = uploaded[2].value;
  const expired = await upload(`${chat}/images`);
  const fresh = await upload(`${chat}/images`);
  const managed = await upload('/system/oss/resources');
  const largePng = await sharp(randomBytes(1536 * 1536 * 3), {
    raw: { width: 1536, height: 1536, channels: 3 },
  })
    .png()
    .toBuffer();
  assert(
    largePng.length > 5 * 1024 * 1024 && largePng.length <= MAX_IMAGE_BYTES,
  );
  const largeManaged = await upload('/system/oss/resources', largePng);
  assert.equal(largeManaged.size, largePng.length);
  assert.deepEqual(written.get(largeManaged.objectKey), largePng);
  const atLimit = Buffer.alloc(10 * 1024 * 1024);
  largePng.copy(atLimit);
  const largeDraft = await upload(`${chat}/images`, atLimit);
  assert.equal(largeDraft.size, atLimit.length);
  assert.deepEqual(written.get(largeDraft.objectKey), atLimit);
  await upload(`${chat}/images`, Buffer.alloc(atLimit.length + 1), 413);
  await assert.rejects(
    h.db.query('UPDATE oss_resources SET size=$2 WHERE id=$1', [
      largeDraft.id,
      atLimit.length + 1,
    ]),
    /oss_resources_size_check/,
  );
  await upload('/system/oss/resources', Buffer.alloc(MAX_IMAGE_BYTES + 1), 413);
  await assert.rejects(
    h.db.query("UPDATE oss_resources SET source='whatsapp' WHERE id=$1", [
      largeManaged.id,
    ]),
    /oss_resources_size_check/,
  );
  const batch = {
    images: [first, second].map((image) => ({
      clientRequestId: randomUUID(),
      mediaAssetId: image.id,
    })),
    textMessage: { clientRequestId: randomUUID(), text: '  Separate text  ' },
    replyToMessageId: messages.list[0].id,
  };
  await h.call(
    actor,
    'POST',
    batchPath,
    {
      ...batch,
      images: [
        batch.images[0],
        { ...batch.images[1], mediaAssetId: randomUUID() },
      ],
    },
    404,
    'NOT_FOUND',
  );
  assert.equal(
    (await h.call<Page<ChatMessage>>(actor, 'GET', `${chat}/messages`)).total,
    3,
  );
  await h.call(
    actor,
    'POST',
    batchPath,
    {
      ...batch,
      textMessage: {
        ...batch.textMessage,
        replyToMessageId: messages.list[0].id,
      },
    },
    400,
    'VALIDATION_ERROR',
  );
  const sendBatch = (input = batch) =>
    h.call<{ messages: ChatMessage[] }>(actor, 'POST', batchPath, input, 201);
  const { messages: group } = await sendBatch();
  assert.deepEqual(
    group.map((m) => [m.kind, m.text, m.status]),
    [
      ['image', '', 'queued'],
      ['image', '', 'queued'],
      ['text', 'Separate text', 'queued'],
    ],
  );
  assert.deepEqual(
    group.slice(0, 2).map((m) => m.attachment?.mediaAssetId),
    [first.id, second.id],
  );
  assert.deepEqual(
    group.map((m) => m.attachment?.contextMessageId),
    ['old-media', undefined, undefined],
  );
  assert.equal(
    (group[0].attachment?.replyTo as { thumbnailUrl: string }).thumbnailUrl,
    archived.thumbnailUrl,
  );
  assert.deepEqual(
    (await sendBatch()).messages.map((m) => m.id),
    group.map((m) => m.id),
  );
  await h.call(
    actor,
    'POST',
    batchPath,
    { ...batch, images: [...batch.images].reverse() },
    409,
    'CONFLICT',
  );
  const laterPage = await h.call<Page<ChatMessage>>(
    actor,
    'GET',
    `${chat}/messages?afterSeq=${messages.list[0].seq}`,
  );
  const shown = laterPage.list.find((m) => m.id === group[0].id);
  assert.equal(
    (shown?.attachment?.replyTo as { thumbnailUrl: string }).thumbnailUrl,
    archived.thumbnailUrl,
  );

  const attempts: Parameters<WhatsappProvider['send']>[] = [];
  provider.send = (...args) => {
    attempts.push(args);
    return Promise.resolve({
      status: 'failed',
      errorCode: 'SYNTHETIC_FAILURE',
    });
  };
  const service = h.get(WhatsappService);
  // Explicit retry from the legacy single-image case is ahead of the batch.
  for (let i = 0; i < 4; i++) assert.equal(await service.dispatchOne(), true);
  assert.equal(await service.dispatchOne(), false);
  assert.deepEqual(
    attempts.slice(1).map((args) => [args[3], args[2], args[5], !!args[6]]),
    [
      [group[0].id, '', 'old-media', true],
      [group[1].id, '', undefined, true],
      [group[2].id, 'Separate text', undefined, false],
    ],
  );

  const protectedIds = [
    draft.id,
    first.id,
    second.id,
    archived.id,
    managed.id,
    prod.id,
  ];
  await h.db.query(
    `UPDATE oss_resources SET created_at=now()-interval '25 hours' WHERE id=ANY($1::uuid[])`,
    [[expired.id, ...protectedIds]],
  );
  const media = h.get(MediaService);
  const remove = storage.remove.bind(storage);
  storage.remove = () => Promise.reject(new Error('synthetic storage outage'));
  await assert.rejects(media.cleanupExpiredDraft(), /synthetic storage outage/);
  const [deleting] = await h.db.query<{ state: string }[]>(
    'SELECT state FROM oss_resources WHERE id=$1',
    [expired.id],
  );
  assert.equal(deleting.state, 'deleting');
  assert.equal(await media.cleanupExpiredDraft(), false);
  storage.remove = remove;
  await h.db.query('UPDATE oss_resources SET available_at=now() WHERE id=$1', [
    expired.id,
  ]);
  assert.equal(await media.cleanupExpiredDraft(), true);
  assert.equal(await media.cleanupExpiredDraft(), false);
  assert.equal(
    [...written.keys()].some((key) => key.includes(expired.id)),
    false,
  );
  assert.ok([...written.keys()].some((key) => key.includes(fresh.id)));
  const [kept] = await h.db.query<{ total: number }[]>(
    'SELECT count(*)::int AS total FROM oss_resources WHERE id=ANY($1::uuid[])',
    [[fresh.id, ...protectedIds]],
  );
  assert.equal(kept.total, protectedIds.length + 1);
  await h.call(
    actor,
    'POST',
    batchPath,
    {
      images: [{ clientRequestId: randomUUID(), mediaAssetId: expired.id }],
    },
    404,
    'NOT_FOUND',
  );
  const mailRoot = await h.actor(
    'headquarters',
    'ROOT',
    null,
    undefined,
    'mango',
  );
  const catalog = '/system/oss/resources';
  const query = catalog + '?keyword=Catalog-mail&kind=image&state=ready';
  const mailPage = await h.call<Page<Resource>>(mailRoot, 'GET', query);
  assert.equal(mailPage.total, 1);
  assert.equal(
    (await h.call<Page<Resource>>(mailRoot, 'GET', query + '&page=2')).list
      .length,
    0,
  );
  const mail = await h.call<Resource>(
    mailRoot,
    'GET',
    catalog + '/' + mailFileId,
  );
  assert.deepEqual(mail, mailPage.list[0]);
  assert.equal(mail.previewable, true);
  assert.equal(mail.clickable, true);
  assert.deepEqual(
    [
      mail.source,
      mail.kind,
      mail.size,
      mail.mailThreadId,
      mail.version,
      mail.objectKey,
      mail.originalUrl,
    ],
    ['mail', 'image', 24, threadId, 1, null, null],
  );
  assert.equal(mail.remark, '');
  const attachmentPath = catalog + '/' + mail.id;
  await h.call(
    root,
    'PUT',
    attachmentPath,
    { version: 1, remark: 'hidden' },
    404,
    'NOT_FOUND',
  );
  await h.call(
    mailRoot,
    'PUT',
    attachmentPath,
    { version: 1, name: 'renamed.jpeg', remark: 'internal' },
    400,
    'VALIDATION_ERROR',
  );
  const saved = await h.call<Resource>(mailRoot, 'PUT', attachmentPath, {
    version: 1,
    remark: 'catalog note fixture',
  });
  assert.deepEqual(
    [saved.name, saved.remark, saved.version],
    [mail.name, 'catalog note fixture', 2],
  );
  const search = await h.call<Page<Resource>>(
    mailRoot,
    'GET',
    catalog + '?keyword=catalog%20note%20fixture',
  );
  assert.deepEqual(
    search.list.map((row) => row.id),
    [mail.id],
  );
  const changes = await Promise.all(
    ['updated', ''].map((remark) =>
      fetch(h.url + attachmentPath, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${mailRoot.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ version: 2, remark }),
      }),
    ),
  );
  assert.deepEqual(
    changes.map((response) => response.status).sort(),
    [200, 409],
  );
  const latest = await h.call<Resource>(mailRoot, 'GET', attachmentPath);
  assert.equal(latest.version, 3);
  const cleared = await h.call<Resource>(mailRoot, 'PUT', attachmentPath, {
    version: 3,
    remark: '',
  });
  assert.deepEqual(
    [cleared.name, cleared.remark, cleared.version],
    [mail.name, '', 4],
  );
  assert.equal((await h.call<Page<Resource>>(root, 'GET', query)).total, 0);
  await h.call(
    root,
    'GET',
    catalog + '/' + mailFileId,
    undefined,
    404,
    'NOT_FOUND',
  );
  const mailDelete = `${attachmentPath}?version=${cleared.version}`;
  await h.call(root, 'DELETE', mailDelete, undefined, 404, 'NOT_FOUND');
  await h.call(mailRoot, 'DELETE', mailDelete, undefined, 409, 'CONFLICT');
  assert.deepEqual(await h.call(mailRoot, 'GET', attachmentPath), cleared);
  const downloadUrl = 'https://media.example.test/signed-mail-download';
  storage.signDocument = (key, purpose, name) => {
    assert.deepEqual(
      [key, purpose, name],
      [mailKey, 'download', 'Catalog-mail.JPEG'],
    );
    return Promise.resolve({ url: downloadUrl });
  };
  const download = `/mail/threads/${threadId}/attachments/${mailFileId}/download`;
  assert.deepEqual(await h.call(mailRoot, 'GET', download), {
    url: downloadUrl,
  });
  await h.call(root, 'GET', download, undefined, 403, 'AUTH_FORBIDDEN');
  const sourceImage = sharp(bytes);
  const inputs: [string, Buffer][] = [
    ['jpeg', await sourceImage.clone().jpeg().toBuffer()],
    ['png', bytes],
    ['webp', await sourceImage.clone().webp().toBuffer()],
    ['gif', await sourceImage.clone().gif().toBuffer()],
    ['avif', await sourceImage.clone().avif().toBuffer()],
    ['tif', await sourceImage.clone().tiff().toBuffer()],
  ];
  const origin = 'https://sunrise-travelops-media.oss-cn-hangzhou.aliyuncs.com';
  const archivedImages = new Map<string, Buffer>();
  storage.signDocument = (key) =>
    Promise.resolve({ url: origin + '/' + key + '?signed=fixture' });
  globalThis.fetch = (input, init) => {
    if (!(input instanceof URL) || input.origin !== origin)
      return originalFetch(input, init);
    const content = archivedImages.get(input.pathname.slice(1));
    assert(content);
    return Promise.resolve(
      new Response(new Uint8Array(content), {
        headers: { 'Content-Length': String(content.length) },
      }),
    );
  };
  try {
    const previewPath = (id: string) =>
      `/mail/threads/${threadId}/attachments/${id}/image-preview`;
    const preview = (path: string) =>
      fetch(h.url + path, {
        headers: { authorization: `Bearer ${mailRoot.token}` },
      });
    for (const [extension, content] of inputs) {
      const id = randomUUID();
      const key = `private/dev/email/${threadId}/${id}.bin`;
      archivedImages.set(key, content);
      await h.db.query(
        `INSERT INTO mail_attachments(id,message_id,file_name,size_bytes,object_key)
         VALUES($1,$2,$3,$4,$5)`,
        [id, messageId, `preview.${extension}`, content.length, key],
      );
      const result = await preview(previewPath(id));
      assert.equal(result.status, 200, extension);
      assert.equal(result.headers.get('content-type'), 'image/webp');
      assert.equal(result.headers.get('cache-control'), 'private, no-store');
      const meta = await sharp(
        Buffer.from(await result.arrayBuffer()),
      ).metadata();
      assert.deepEqual(
        [meta.format, meta.width, meta.height],
        ['webp', 320, 240],
        extension,
      );
      if (extension === 'jpeg') {
        const large = await preview(previewPath(id) + '?size=large');
        assert.equal(large.status, 200);
        const full = await sharp(
          Buffer.from(await large.arrayBuffer()),
        ).metadata();
        assert.deepEqual([full.width, full.height], [800, 600]);
        await h.call(
          root,
          'GET',
          previewPath(id),
          undefined,
          403,
          'AUTH_FORBIDDEN',
        );
        await h.call(
          await h.actor('website'),
          'GET',
          previewPath(id),
          undefined,
          404,
          'NOT_FOUND',
        );
        await h.call(
          mailRoot,
          'GET',
          previewPath(id) + '?size=unknown',
          undefined,
          400,
          'VALIDATION_ERROR',
        );
      }
    }
    const invalidBytes = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
    );
    archivedImages.set(mailKey, invalidBytes);
    await h.db.query('UPDATE mail_attachments SET size_bytes=$2 WHERE id=$1', [
      mailFileId,
      invalidBytes.length,
    ]);
    await h.call(
      mailRoot,
      'GET',
      previewPath(mailFileId),
      undefined,
      400,
      'VALIDATION_ERROR',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  const gallery = '/website/vehicle-galleries';
  assert.equal(
    (await h.call<Page<VehicleGallery>>(actor, 'GET', gallery)).total,
    0,
  );
  // Upgrade a previously published gallery, leaving the other transport independent.
  const legacyPhoto = await upload('/system/oss/resources');
  const legacyRunner = h.db.createQueryRunner();
  try {
    const migration = new IndependentWebsiteVehicles1796256055000();
    await deletion.down(legacyRunner);
    await pdfMigration.down(legacyRunner);
    await migration.down(legacyRunner);
    await legacyRunner.query(`INSERT INTO resource_transports(code,name,seats,service_level,unit)
      VALUES(next_business_code('VEH'),'No gallery',7,'standard','vehicleDay')`);
    await legacyRunner.query(
      `INSERT INTO website_vehicle_photos(asset_id,transport_id,position,description,updated_by)
      SELECT id,$1,1,'Legacy view',actor_id FROM oss_resources WHERE id=$2`,
      [ordinaryId, legacyPhoto.id],
    );
    await legacyRunner.startTransaction();
    await migration.up(legacyRunner);
    await pdfMigration.up(legacyRunner);
    await deletion.up(legacyRunner);
    await legacyRunner.commitTransaction();
  } finally {
    if (legacyRunner.isTransactionActive)
      await legacyRunner.rollbackTransaction();
    await legacyRunner.release();
  }
  await h.db.query(
    "UPDATE resource_transports SET name='Ordinary' WHERE id=$1",
    [ordinaryId],
  );
  const upgraded = await h.call<
    Page<VehicleGallery> & { units: { code: string }[] }
  >(actor, 'GET', gallery);
  assert.equal(upgraded.total, 1);
  assert.equal(upgraded.list[0].name, '宇通38座');
  assert.equal(upgraded.list[0].photos[0].description, 'Legacy view');
  assert.ok(upgraded.units.some((u) => u.code === 'vehicleDay'));
  const basics = {
    name: '宇通38座',
    serviceLevel: 'vip',
    seats: 38,
    unit: 'vehicleDay',
    status: 'enabled',
    phone: 'internal',
    remark: 'private',
  };
  const empty = { ...basics, photos: [] };
  await h.call(actor, 'POST', gallery, empty, 403, 'AUTH_FORBIDDEN');
  await h.call(
    root,
    'POST',
    gallery,
    { ...empty, unit: 'invalid' },
    400,
    'VALIDATION_ERROR',
  );
  await h.call(
    root,
    'POST',
    gallery,
    { ...empty, seats: 0 },
    400,
    'VALIDATION_ERROR',
  );
  await h.call(
    root,
    'POST',
    gallery,
    { ...empty, photos: [{ assetId: legacyPhoto.id }] },
    400,
    'VALIDATION_ERROR',
  );
  const disabled = await h.call<VehicleGallery>(
    root,
    'POST',
    gallery,
    { ...empty, status: 'disabled' },
    201,
  );
  assert.deepEqual(disabled.photos, []);
  const vehicleFile = (buffer: Buffer, mime: string, name: string) => {
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(buffer)], { type: mime }),
      name,
    );
    return form;
  };
  for (const format of ['webp', 'gif'] as const) {
    const content = await sharp(bytes).toFormat(format).toBuffer();
    await h.call(
      root,
      'POST',
      gallery + '/photos',
      vehicleFile(content, 'image/png', 'fake.png'),
      400,
      'VALIDATION_ERROR',
    );
  }
  await h.call(
    root,
    'POST',
    gallery + '/photos',
    vehicleFile(Buffer.alloc(atLimit.length + 1), 'image/png', 'over.png'),
    413,
    'PAYLOAD_TOO_LARGE',
  );
  const galleryForm = new FormData();
  for (const name of ['first.png', 'second.png'])
    galleryForm.append(
      'files',
      new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
      name,
    );
  const savedPhotos = await h.call<
    { ok: boolean; value: { assetId: string } }[]
  >(root, 'POST', gallery + '/photos/batch', galleryForm, 201);
  assert.equal(savedPhotos.length, 2);
  assert(savedPhotos.every((photo) => photo.ok && photo.value.assetId));
  const photos = [];
  for (let i = 0; i < 3; i++) {
    const form =
      i === 1
        ? vehicleFile(
            await sharp(bytes).jpeg().toBuffer(),
            'image/jpeg',
            '微信图片_20261218133634.jpg',
          )
        : vehicleFile(i === 2 ? atLimit : bytes, 'image/png', 'photo.png');
    const photo = await h.call<{ assetId: string }>(
      root,
      'POST',
      gallery + '/photos',
      form,
      201,
    );
    if (i === 1)
      assert.deepEqual(
        await h.db.query('SELECT name FROM oss_resources WHERE id=$1', [
          photo.assetId,
        ]),
        [{ name: '微信图片_20261218133634.jpg' }],
      );
    photos.unshift({
      assetId: photo.assetId,
      description: i === 1 ? ' Seats ' : '  ',
    });
  }
  const vehicle = await h.call<VehicleGallery & { code: string }>(
    root,
    'POST',
    gallery,
    { ...basics, photos },
    201,
  );
  assert.notEqual(vehicle.id, ordinaryId);
  assert.match(vehicle.code, /^WVE-/);
  assert.equal(vehicle.photos.length, 3);
  assert.deepEqual(
    await h.db.query('SELECT name FROM resource_transports WHERE id=$1', [
      ordinaryId,
    ]),
    [{ name: 'Ordinary' }],
  );
  assert.deepEqual(
    await h.db.query('SELECT id FROM resource_transports WHERE id=$1', [
      vehicle.id,
    ]),
    [],
  );
  const vehicleId = vehicle.id;
  const vehiclePath = gallery + '/' + vehicleId;
  const input = {
    ...basics,
    remark: 'private edit',
    version: vehicle.version,
    photos,
  };
  await h.call(actor, 'PUT', vehiclePath, input, 403, 'AUTH_FORBIDDEN');
  await h.call(
    root,
    'PUT',
    vehiclePath,
    { ...input, photos: [{ assetId: draft.id }] },
    400,
    'VALIDATION_ERROR',
  );
  const savedGallery = await h.call<VehicleGallery>(
    root,
    'PUT',
    vehiclePath,
    input,
  );
  assert.deepEqual(
    savedGallery.photos.map((p) => p.description),
    ['', 'Seats', ''],
  );
  assert.deepEqual(
    savedGallery.photos.map((p) => p.assetId),
    photos.map((p) => p.assetId),
  );
  await h.call(root, 'PUT', vehiclePath, input, 409, 'CONFLICT');
  assert.equal(
    (
      await h.call<Page<VehicleGallery>>(
        actor,
        'GET',
        gallery + '?channel=whatsapp',
      )
    ).list[0].version,
    savedGallery.version,
  );
  for (const [index, ext] of [
    [0, 'png'],
    [1, 'jpg'],
  ] as const) {
    const { assetId, originalUrl } = savedGallery.photos[index];
    const key = 'dev/upload/' + assetId + '/original.' + ext;
    assert.equal(originalUrl, 'https://media.example.test/' + key);
    const stored = written.get(key);
    assert.ok(stored);
    if (index === 0) assert(stored.length > 5 * 1024 * 1024);
    assert.equal(
      (await sharp(stored).metadata()).format,
      ext === 'png' ? 'png' : 'jpeg',
    );
  }
  // Both entry points share a private file, but each draft owns its attachment.
  const email = h.get(AliMailProvider);
  Object.defineProperty(email, 'enabled', { get: () => true });
  await h.db.query(
    'UPDATE mail_runtime_settings SET inbound_enabled=false,sent_sync_enabled=false,outbound_enabled=true',
  );
  await h.db.query("UPDATE users SET english_name='Test' WHERE id=$1", [
    mailRoot.id,
  ]);
  await h.db.query(
    `UPDATE mail_messages SET internet_id='test@example.test',sender='{"email":"client@example.test"}' WHERE id=$1`,
    [messageId],
  );
  const compose = await h.call<MailMessage>(
    mailRoot,
    'POST',
    '/mail/drafts',
    { mailbox: MAILBOX, to: [], cc: [], subject: '', body: '' },
    201,
  );
  const reply = await h.call<MailMessage>(
    mailRoot,
    'POST',
    `/mail/threads/${threadId}/messages/${messageId}/reply`,
    undefined,
    201,
  );
  const draftPath = (d: MailMessage) =>
    `/mail/threads/${d.threadId}/drafts/${d.id}`;
  const attach = (d: MailMessage, g: VehicleGallery, status = 201) =>
    h.call<MailMessage>(
      mailRoot,
      'POST',
      draftPath(d) + '/vehicle-pdf',
      { version: d.version, vehicleId: g.id, vehicleVersion: g.version },
      status,
      status === 201 ? 'SUCCESS' : 'CONFLICT',
    );
  let latestDraft: MailMessage;
  let savedPdfPath: string;
  const pdfKeys: string[] = [];
  let reads = 0;
  storage.putMail = (key, data, size) => {
    assert(Buffer.isBuffer(data));
    assert.equal(data.length, size);
    assert.equal(data.subarray(0, 5).toString(), '%PDF-');
    assert(data.includes('/Count 3 '));
    pdfKeys.push(key);
    written.set(key, data);
    return Promise.resolve({ etag: 'synthetic' });
  };
  globalThis.fetch = (url, init) => {
    if (
      typeof url !== 'string' ||
      (!url.startsWith('https://media.example.test/') &&
        !url.startsWith(origin + '/'))
    )
      return originalFetch(url, init);
    const key = new URL(url).pathname.slice(1);
    if (key.startsWith('dev/upload/')) reads++;
    const data = written.get(key);
    assert(data);
    return Promise.resolve(new Response(new Uint8Array(data)));
  };
  try {
    await h.call(
      root,
      'POST',
      draftPath(compose) + '/vehicle-pdf',
      {
        version: compose.version,
        vehicleId,
        vehicleVersion: savedGallery.version,
      },
      403,
      'AUTH_FORBIDDEN',
    );
    await attach(compose, disabled, 409);
    await attach(compose, vehicle, 409);
    assert.equal(reads, 0);
    const [a, b] = await Promise.all([
      attach(compose, savedGallery),
      attach(reply, savedGallery),
    ]);
    assert.equal(reads, 3);
    assert.equal(pdfKeys.length, 1);
    assert.equal(a.attachments[0].fileName, '宇通38座.pdf');
    assert(a.attachments[0].available);
    assert.notEqual(a.attachments[0].id, b.attachments[0].id);
    assert.equal((await attach(a, savedGallery)).version, a.version);
    await attach(compose, savedGallery, 409);
    const removed = await h.call<MailMessage>(
      mailRoot,
      'DELETE',
      draftPath(a) + '/attachments/' + a.attachments[0].id,
    );
    await h.get(MailSync).poll();
    assert(written.has(pdfKeys[0]));
    assert.deepEqual(
      await h.db.query('SELECT id FROM mail_attachments WHERE id=$1', [
        a.attachments[0].id,
      ]),
      [],
    );

    const downloadPath = `/mail/threads/${threadId}/attachments/${b.attachments[0].id}/download`;
    const first = await h.call<{ url: string }>(mailRoot, 'GET', downloadPath);
    assert(first.url.includes(pdfKeys[0]));
    let sent: Buffer | undefined;
    email.createReply = () =>
      Promise.resolve({ id: 'mock', internetId: 'reply@example.test' });
    email.upload = (_mailbox, _id, _name, data) => {
      sent = data;
      return Promise.resolve();
    };
    email.send = () => Promise.resolve();
    const delivered = await h.call<MailMessage>(
      mailRoot,
      'POST',
      draftPath(b) + '/send',
      { version: b.version },
      201,
    );
    assert.equal(delivered.state, 'sent');
    assert.deepEqual(sent, written.get(pdfKeys[0]));
    const listed = await h.call<Resource>(
      mailRoot,
      'GET',
      catalog + '/' + b.attachments[0].id,
    );
    assert.equal(listed.mailThreadId, threadId);
    assert.equal(listed.name, '宇通38座.pdf');
    const internal = await h.call<VehicleGallery>(root, 'PUT', vehiclePath, {
      ...input,
      version: savedGallery.version,
      remark: 'internal only',
    });
    const same = await attach(removed, internal);
    assert.equal(reads, 3);
    const changed = await h.call<VehicleGallery>(root, 'PUT', vehiclePath, {
      ...input,
      version: internal.version,
      photos: [...photos].reverse(),
    });
    latestDraft = await attach(same, changed);
    savedPdfPath = downloadPath;
    assert.equal(pdfKeys.length, 2);
    assert.equal(reads, 6);
    assert.notEqual(pdfKeys[0], pdfKeys[1]);
    assert.deepEqual(await h.call(mailRoot, 'GET', downloadPath), first);
    await h.call(root, 'PUT', vehiclePath, {
      ...input,
      version: changed.version,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  const vehicleMessage = chat + '/vehicle-messages';
  const sendVehicle = {
    vehicleId,
    version: savedGallery.version,
    clientRequestId: randomUUID(),
  };
  const queued = await h.call<ChatMessage>(
    actor,
    'POST',
    vehicleMessage,
    sendVehicle,
    201,
  );
  assert.equal(queued.text, '宇通38座');
  assert.equal(queued.kind, 'carousel');
  assert.ok(!JSON.stringify(queued.attachment).includes('private edit'));
  assert.ok(!JSON.stringify(queued.attachment).includes('internal'));
  const clearedGallery = await h.call<VehicleGallery>(
    root,
    'PUT',
    vehiclePath,
    {
      ...basics,
      status: 'disabled',
      version: savedGallery.version,
      photos: [],
    },
  );
  assert.equal(
    (await h.call<ChatMessage>(actor, 'POST', vehicleMessage, sendVehicle, 201))
      .id,
    queued.id,
  );
  await h.call(
    actor,
    'POST',
    vehicleMessage,
    { ...sendVehicle, clientRequestId: randomUUID() },
    409,
    'CONFLICT',
  );
  const restored = await h.call<VehicleGallery>(root, 'PUT', vehiclePath, {
    ...input,
    version: clearedGallery.version,
  });
  const removePath = vehiclePath + '?version=' + restored.version;
  await h.call(actor, 'DELETE', removePath, undefined, 403, 'AUTH_FORBIDDEN');
  await h.call(root, 'DELETE', vehiclePath, undefined, 400, 'VALIDATION_ERROR');
  await h.call(
    root,
    'DELETE',
    vehiclePath + '?version=' + vehicle.version,
    undefined,
    409,
    'CONFLICT',
  );
  await h.call(root, 'DELETE', removePath, undefined, 204);
  await h.call(
    mailRoot,
    'POST',
    draftPath(latestDraft) + '/vehicle-pdf',
    {
      version: latestDraft.version,
      vehicleId,
      vehicleVersion: restored.version,
    },
    404,
    'NOT_FOUND',
  );
  assert(
    (await h.call<{ url: string }>(mailRoot, 'GET', savedPdfPath)).url.includes(
      pdfKeys[0],
    ),
  );
  await h.call(
    root,
    'DELETE',
    gallery + '/' + disabled.id + '?version=' + disabled.version,
    undefined,
    204,
  );
  await h.call(root, 'DELETE', removePath, undefined, 404, 'NOT_FOUND');
  assert.deepEqual(
    await h.db.query(
      "SELECT detail::jsonb->>'recordId' AS id FROM operation_logs WHERE category='website-config' AND action='删除独立站车型' AND success AND detail::jsonb->>'recordId'=$1",
      [vehicleId],
    ),
    [{ id: vehicleId }],
  );
  await h.call(root, 'PUT', vehiclePath, input, 404, 'NOT_FOUND');
  for (const suffix of ['', '?channel=mail', '?channel=whatsapp']) {
    const page = await h.call<Page<VehicleGallery>>(
      actor,
      'GET',
      gallery + suffix,
    );
    assert(!page.list.some((v) => v.id === vehicleId));
  }
  assert.deepEqual(
    await h.db.query(
      'SELECT v.updated_by,count(p.asset_id)::int AS photos FROM website_vehicles v JOIN website_vehicle_photos p ON p.vehicle_id=v.id WHERE v.id=$1 AND v.deleted_at IS NOT NULL GROUP BY v.updated_by',
      [vehicleId],
    ),
    [{ updated_by: root.id, photos: 3 }],
  );
  await h.call(
    actor,
    'POST',
    vehicleMessage,
    { ...sendVehicle, clientRequestId: randomUUID() },
    404,
    'NOT_FOUND',
  );
  const detail = await h.call<Resource>(
    root,
    'GET',
    '/system/oss/resources/' + photos[0].assetId,
  );
  assert.equal(detail.referenceCount, 1);
  await h.call(
    root,
    'DELETE',
    '/system/oss/resources/' + detail.id + '?version=' + detail.version,
    undefined,
    409,
    'CONFLICT',
  );
  assert.equal(await service.dispatchOne(), true);
  const carousel = attempts.at(-1)?.[8];
  assert.ok(carousel);
  assert.equal(carousel.action.cards.length, 3);
  assert.deepEqual(
    carousel.action.cards.map(
      (card) => card.action.buttons[0].quick_reply.title,
    ),
    ['This one', 'This one', 'This one'],
  );
  assert.deepEqual(
    carousel.action.cards.map((card) => card.header.image.link),
    savedGallery.photos.map((photo) => photo.originalUrl),
  );
  assert.deepEqual(
    carousel.action.cards.map((card) => card.body.text),
    ['宇通38座', 'Seats', '宇通38座'],
  );
  const resent = await h.call<ChatMessage>(
    actor,
    'POST',
    chat + '/messages/' + queued.id + '/retry',
    { clientRequestId: randomUUID() },
    201,
  );
  assert.deepEqual(resent.attachment, queued.attachment);
  // The vehicle is soft-deleted. Resolve the clicked photo from the sent snapshot, off-page.
  provider.send = () =>
    Promise.resolve({ status: 'accepted', providerId: 'saved-carousel' });
  assert.equal(await service.dispatchOne(), true);
  const clickPhoto = async (payload: string) => {
    await events.receive(
      {
        MessageId: randomUUID(),
        From: 'ZZ.synthetic',
        FromUserId: 'ZZ.synthetic',
        To: '0000000000',
        Type: 'REPLY',
        Message: JSON.stringify({ text: 'This one', payload }),
        Context: { id: 'saved-carousel' },
        Timestamp: Date.now(),
      },
      'inbound',
    );
    assert.equal(await events.processOne(), true);
    const { list } = await h.call<Page<ChatMessage>>(
      actor,
      'GET',
      `${chat}/messages?pageSize=1`,
    );
    assert.equal(list[0].text, 'This one');
    const quote = list[0].attachment?.replyTo as Record<string, unknown>;
    assert.equal(quote.id, resent.id);
    assert.equal(quote.text, '宇通38座');
    return quote.vehiclePhoto;
  };
  for (const index of [1, 0]) {
    const photo = savedGallery.photos[index];
    assert.deepEqual(
      await clickPhoto(
        carousel.action.cards[index].action.buttons[0].quick_reply.id,
      ),
      {
        position: index + 1,
        description: photo.description,
        thumbnailUrl: photo.thumbnailUrl,
      },
    );
  }
  assert.equal(await clickPhoto('vehicle_' + randomUUID()), undefined);
  console.log(
    `PASS media: old-data upgrade/repeat, archive/thumbnail, CRUD/CAS/references, scope/env, multipart validation, image idempotency/retry/provider, batch atomicity/order, quote thumbnail, expired draft recovery, private mail catalog, remarks, download and preview; ${h.requests} requests`,
  );
}
main()
  .finally(() => h.close())
  .catch((e: unknown) => {
    console.error(e);
    process.exitCode = 1;
  });
