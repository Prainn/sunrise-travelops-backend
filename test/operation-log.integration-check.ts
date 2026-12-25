import { DisableAutomaticOperationLogs1796256019000 } from '../src/migrations/1796256019000-DisableAutomaticOperationLogs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OperationLogsService } from '../src/operation-logs/operation-logs.service';
import { OperationLogEntity } from '../src/operation-logs/operation-log.entity';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import { MediaStorage } from '../src/media/media.storage';
import { randomUUID } from 'node:crypto';
import { AuditOperationOutcomes1796256018000 } from '../src/migrations/1796256018000-AuditOperationOutcomes';
import { CardAI } from '../src/trip-cards/card-ai';
import type { CardContent } from '../src/trip-cards/card.dto';
import { IsolationHarness, type Actor } from './business-isolation.harness';

interface AuditRow {
  id: string;
  category: string;
  action: string;
  actor_name: string;
  actor_id: string | null;
  scope: string | null;
  result: string | null;
  detail: string;
  time: Date;
}
function detail(row: AuditRow): Record<string, unknown> {
  return JSON.parse(row.detail) as Record<string, unknown>;
}

async function verifyOtherJobs(
  h: IsolationHarness,
  account: string,
  user: Actor,
) {
  const [country] = await h.db.query<{ id: string }[]>(
    `INSERT INTO system_business_dictionary_items(type_id,name,english_name,code)
     SELECT id,'审计测试','Audit','AUDIT' FROM system_business_dictionary_types WHERE code='country-region' RETURNING id`,
  );
  const inquiry = await h.call<{ id: string; version: number }>(
    user,
    'POST',
    '/inquiries',
    { isSeries: true, countryItemId: country.id },
    201,
  );
  await h.call(
    user,
    'POST',
    `/inquiries/${inquiry.id}/follow-ups`,
    {
      version: inquiry.version,
      requestId: randomUUID(),
      remark: 'isolated private input',
      nextFollowUpAt: new Date(Date.now() + 30 * 86400000).toISOString(),
      reminderDays: 1,
    },
    201,
  );
  await h.db.transaction(async (manager) => {
    const insert = async (sql: string, params: unknown[]) =>
      (await manager.query<{ id: string }[]>(sql + ' RETURNING id', params))[0]
        .id;
    await manager.query(
      "UPDATE inquiry_follow_up_reminders SET status='failed',delivery_unknown=true WHERE inquiry_id=$1",
      [inquiry.id],
    );
    const ledger = await insert(
      `INSERT INTO direct_ledgers(business_unit,received_date,source,creator_id,creator_name,operator_id,operator_name,receiving_account_name,updated_by)
      VALUES('website',current_date,'fixture',$1,'Audit',$1,'Audit','独立站',$1)`,
      [user.id],
    );
    await manager.query(
      `INSERT INTO feishu_ledger_notifications(ledger_id,ledger_version,kind,recipient_id,status)
      VALUES($1,1,'review',$2,'skipped')`,
      [ledger, user.id],
    );
    const contact = await insert(
      'INSERT INTO whatsapp_contacts(account_id) VALUES($1)',
      [account],
    );
    const conv = await insert(
      'INSERT INTO whatsapp_conversations(account_id,contact_id) VALUES($1,$2)',
      [account, contact],
    );
    const message = await insert(
      `INSERT INTO whatsapp_messages(account_id,conversation_id,direction,source,kind,status,occurred_at,text)
      VALUES($1,$2,'inbound','customer','document','received',now(),'isolated private input')`,
      [account, conv],
    );
    const batch = await insert(
      `INSERT INTO whatsapp_notification_batches(conversation_id,type,due_at,status)
      VALUES($1,'whatsapp_unassigned',now(),'cancelled')`,
      [conv],
    );
    await manager.query(
      `INSERT INTO whatsapp_notification_deliveries(batch_id,recipient_id,open_id,next_attempt_at,status)
      VALUES($1,$2,'isolated private input',now(),'unknown')`,
      [batch, user.id],
    );
    const media = await insert(
      `INSERT INTO oss_resources(environment,name,kind,source,state)
      VALUES('dev','isolated private input','image','management','deleting')`,
      [],
    );
    await manager.query('DELETE FROM oss_resources WHERE id=$1', [media]);
    const doc = await insert(
      `INSERT INTO whatsapp_documents(id,conversation_id,actor_identity_id,file_name,extension,mime_type,size_bytes,state)
      VALUES(gen_random_uuid(),$1,$2,'isolated private input','pdf','application/pdf',1,'deleting')`,
      [conv, user.identityId],
    );
    await manager.query('DELETE FROM whatsapp_documents WHERE id=$1', [doc]);
    await manager.query(
      `INSERT INTO whatsapp_document_archives(message_id,environment,state)
      VALUES($1,'dev','failed')`,
      [message],
    );
    const rows = await manager.query<AuditRow[]>(
      "SELECT * FROM operation_logs WHERE actor_name='系统任务'",
    );
    assert.equal(rows.length, 0);
  });
}

async function verifyTripCardLogs(h: IsolationHarness, admin: Actor) {
  // Only the translator is stubbed. Exercise the real publication transaction and HTTP guards.
  h.get(CardAI).translate = (content) =>
    Promise.resolve(structuredClone(content));
  const actor = await h.actor('website');
  const base = '/website/trip-cards';
  const { id } = await h.call(
    actor,
    'POST',
    base,
    {
      requestId: randomUUID(),
      ownerId: actor.id,
      operatorId: actor.id,
      customerName: 'audit-private-name',
      title: 'audit-private-title',
      pax: 1,
      startDate: '2099-01-01',
      days: [{ cities: [{ id: null, name: '昆明' }], attractionIds: [] }],
    },
    201,
  );
  const path = base + '/' + id;
  const { draft, version } = await h.call<{
    draft: CardContent;
    version: number;
  }>(actor, 'GET', path);
  draft.guests = [
    { id: randomUUID(), name: 'Audit Private Guest' },
    { id: randomUUID(), name: 'Other Traveller' },
  ];
  draft.cities[0].intro = 'audit-private-intro';
  draft.summary = 'audit-private-summary';
  draft.days[0].highlight = 'audit-private-highlight';
  const saved = await h.call(actor, 'PUT', path, { draft, version });
  await h.call(actor, 'POST', path + '/publish', { version }, 409, 'CONFLICT');
  await h.call(
    actor,
    'POST',
    path + '/publish',
    { version: saved.version },
    202,
  );
  let link: string | null = null;
  for (let i = 0; i < 50; i++) {
    const status = await h.call<{ link: string | null }>(actor, 'GET', path);
    if (status.link) {
      link = status.link;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert(link, 'Published card must have a guest link');
  const token = new URL(link).hash.slice(1);
  type GuestView = {
    session: string;
    guestName: string;
    zh: { summary: string };
    en: unknown;
  };
  const guest = (
    credentials: { name: string } | { session: string },
    status = 200,
    code = 'SUCCESS',
  ) =>
    h.call<GuestView>(
      undefined,
      'POST',
      'name' in credentials ? '/my-trip/verify' : '/my-trip/read',
      { token, ...credentials },
      status,
      code,
      false,
    );
  const visitor = { name: 'audit   private GUEST' };
  const verified = await guest(visitor);
  assert.equal(verified.guestName, draft.guests[0].name);
  assert(!JSON.stringify(verified).includes(draft.guests[1].name));
  const second = await guest({ name: draft.guests[1].name });
  assert.equal(second.guestName, draft.guests[1].name);
  assert(!JSON.stringify(second).includes(verified.guestName));
  const session = { session: verified.session };
  const refreshed = await guest(session);
  assert.equal(refreshed.zh.summary, draft.summary);
  assert.deepEqual(refreshed, verified);
  await guest({ session: randomUUID() }, 403, 'AUTH_FORBIDDEN');
  const manual = path + '/manual';
  const record = await h.call<{
    version: number;
    customerName: string;
    canChangeOwner: boolean;
    canChangeOperator: boolean;
  }>(actor, 'GET', manual);
  assert.equal(record.customerName, 'audit-private-name');
  assert.equal(record.canChangeOwner, false);
  assert.equal(record.canChangeOperator, true);
  const other = await h.actor('website');
  await h.call(other, 'GET', manual, undefined, 404, 'NOT_FOUND');
  const basics = {
    version: record.version,
    ownerId: actor.id,
    operatorId: other.id,
    customerName: 'audit-private-new',
    title: draft.title,
    pax: 2,
    startDate: '2099-01-01',
  };
  const updated = await h.call(actor, 'PUT', manual, basics);
  const internal = await h.call<{
    status: string;
    link: string;
    operatorId: string;
    pax: number;
    draft: CardContent;
  }>(actor, 'GET', path);
  assert.equal(internal.status, 'published');
  assert.equal(internal.link, link);
  assert.equal(internal.operatorId, other.id);
  assert.equal(internal.pax, 2);
  assert.deepEqual(internal.draft, draft);
  await h.call(actor, 'PUT', manual, basics, 409, 'CONFLICT');
  await h.call(
    other,
    'PUT',
    manual,
    { ...basics, version: updated.version, ownerId: other.id },
    403,
    'AUTH_FORBIDDEN',
  );
  const moved = await h.call(actor, 'PUT', manual, {
    ...basics,
    operatorId: actor.id,
    version: updated.version,
    title: 'audit-private-changed',
    startDate: '2099-01-04',
  });
  const after = await h.call<{
    status: string;
    link: string;
    operatorId: string | null;
    draft: CardContent;
  }>(actor, 'GET', path);
  assert.equal(after.status, 'draft');
  assert.equal(after.link, link);
  assert.equal(after.operatorId, actor.id);
  assert.equal(after.draft.days[0].date, '2099-01-04');
  assert.deepEqual(after.draft.guests, draft.guests);
  assert.deepEqual(await guest(session), verified);
  await h.call(other, 'GET', manual, undefined, 404, 'NOT_FOUND');
  await h.call(actor, 'POST', path + '/revoke', { version: moved.version });
  await h.call(actor, 'GET', manual, undefined, 409, 'CONFLICT');
  await guest(session, 404, 'NOT_FOUND');
  await guest(visitor, 404, 'NOT_FOUND');
  const result = await h.call<{ list: AuditRow[]; total: number }>(
    admin,
    'GET',
    '/system/operation-logs?category=trip-card&scope=website',
  );
  assert.equal(result.total, 9);
  assert.deepEqual(
    result.list.map((row) => [row.action, row.result]),
    [
      ['撤销行程卡片', 'success'],
      ['编辑手动行程卡片记录', 'success'],
      ['编辑手动行程卡片记录', 'denied'],
      ['编辑手动行程卡片记录', 'failure'],
      ['编辑手动行程卡片记录', 'success'],
      ['提交发布行程卡片', 'pending'],
      ['提交发布行程卡片', 'failure'],
      ['编辑行程卡片', 'success'],
      ['手动新建行程卡片', 'success'],
    ],
  );
  assert(result.list.every((row) => detail(row).recordId === id));
  assert(!JSON.stringify(result.list).includes('audit-private'));
  assert.equal(detail(result.list[1]).version, moved.version);

  const client = {
    eventId: randomUUID(),
    page: 'WebsiteTripCards',
    action: 'cancel',
    recordId: id,
    value: 'trip-publish',
    result: 'cancelled',
    occurredAt: new Date().toISOString(),
  };
  const post = '/system/operation-logs/client-events';
  await h.call(actor, 'POST', post, client, 204);
  await h.call(actor, 'POST', post, client, 204);
  await h.call(
    actor,
    'POST',
    post,
    { ...client, value: 'audit-private-link' },
    400,
    'VALIDATION_ERROR',
  );
  const events = await h.call<{ list: AuditRow[]; total: number }>(
    admin,
    'GET',
    '/system/operation-logs?category=client&scope=website',
  );
  assert.equal(events.total, 1);
  assert.equal(detail(events.list[0]).value, 'trip-publish');
  assert.equal(events.list[0].result, 'cancelled');
  await h.call(
    undefined,
    'POST',
    path + '/revoke',
    { version: saved.version },
    401,
    'AUTH_TOKEN_INVALID',
  );
  const denied = await h.call<{ list: AuditRow[]; total: number }>(
    admin,
    'GET',
    '/system/operation-logs?category=trip-card&scope=unknown',
  );
  assert.equal(denied.total, 1);
  assert.equal(denied.list[0].result, 'denied');
  assert.equal(detail(denied.list[0]).recordId, id);
}

async function verifyManualOperators(h: IsolationHarness) {
  const owner = await h.actor('website', 'COORDINATOR', 'reception');
  const operator = await h.actor('website', 'COORDINATOR', 'operation');
  const both = await h.actor('website');
  const outside = await h.actor('linxi');
  const base = '/website/trip-cards';
  type Options = { operators: { id: string }[] };
  const checkOptions = ({ operators }: Options) => {
    const ids = operators.map((item) => item.id);
    assert(ids.includes(operator.id) && ids.includes(both.id));
    assert(!ids.includes(owner.id) && !ids.includes(outside.id));
  };
  checkOptions(await h.call<Options>(owner, 'GET', base + '/manual-options'));
  const basics = {
    ownerId: owner.id,
    customerName: 'test',
    title: 'test',
    pax: 1,
    startDate: '2099-01-01',
  };
  const create = {
    ...basics,
    requestId: randomUUID(),
    days: [{ cities: [{ id: null, name: '昆明' }], attractionIds: [] }],
  };
  for (const operatorId of [undefined, null, '', owner.id, outside.id]) {
    await h.call(
      owner,
      'POST',
      base,
      { ...create, operatorId },
      400,
      'VALIDATION_ERROR',
    );
  }
  const { id } = await h.call(
    owner,
    'POST',
    base,
    { ...create, operatorId: operator.id },
    201,
  );
  const path = base + '/' + id + '/manual';
  const locked = await h.call<Options>(operator, 'GET', path);
  assert.deepEqual(locked.operators, []);
  // A historical card may not have an operator yet.
  await h.db.query('UPDATE trip_cards SET manual_operator=NULL WHERE id=$1', [
    id,
  ]);
  const record = await h.call<
    Options & { version: number; operatorId: string | null }
  >(owner, 'GET', path);
  checkOptions(record);
  assert.equal(record.operatorId, null);
  const update = { ...basics, version: record.version };
  for (const operatorId of [undefined, null, '', owner.id, outside.id]) {
    await h.call(
      owner,
      'PUT',
      path,
      { ...update, operatorId },
      400,
      'VALIDATION_ERROR',
    );
  }
  await h.call(owner, 'PUT', path, { ...update, operatorId: both.id });
  const saved = await h.call<{ operatorId: string }>(owner, 'GET', path);
  assert.equal(saved.operatorId, both.id);
}

async function verifyCityImages(h: IsolationHarness, root: Actor) {
  const actor = await h.actor('website');
  const other = await h.actor('website');
  const config = h.get(ConfigService);
  config.set('OSS_MEDIA_ENABLED', 'true');
  config.set('OSS_MEDIA_ENVIRONMENT', 'dev');
  config.set('OSS_MEDIA_SOCKET', '/synthetic.sock');
  config.set('OSS_MEDIA_PUBLIC_ORIGIN', 'https://media.example.test');
  const keys: string[] = [];
  h.get(MediaStorage).put = (key) => {
    keys.push(key);
    return Promise.resolve({ etag: 'synthetic' });
  };
  const image = await sharp({
    create: { width: 32, height: 32, channels: 3, background: '#0088ff' },
  })
    .png()
    .toBuffer();
  const base = '/website/trip-cards';
  const cityId = randomUUID();
  const setLibrary = (imageId: string | null) =>
    h.db.query(
      `UPDATE website_config_versions v SET config=jsonb_set(v.config,'{cities}',$1::jsonb)
       FROM website_config_current c WHERE c.business_unit='website' AND c.version=v.version`,
      [
        JSON.stringify([
          { id: cityId, nameZh: '昆明', status: 'enabled', imageId },
        ]),
      ],
    );
  await setLibrary(null);
  const { id } = await h.call(
    actor,
    'POST',
    base,
    {
      requestId: randomUUID(),
      ownerId: actor.id,
      operatorId: actor.id,
      customerName: 'test',
      title: 'test',
      pax: 1,
      startDate: '2099-01-01',
      days: [
        {
          cities: [
            { id: cityId, name: '昆明' },
            { id: null, name: '同名手填' },
          ],
          attractionIds: [],
        },
      ],
    },
    201,
  );
  const path = base + '/' + id;
  const endpoint = path + '/city-images';
  type Result = {
    version: number;
    images: Record<string, string>;
    customCityIds: string[];
    updatedCount: number;
  };
  const read = () =>
    h.call<Result & { draft: CardContent; link: string | null }>(
      actor,
      'GET',
      path,
    );
  const form = (version: number, action: string, city?: string) => {
    const data = new FormData();
    data.set('version', String(version));
    data.set('action', action);
    if (city) data.set('cityId', city);
    if (action === 'upload')
      data.set(
        'file',
        new Blob([new Uint8Array(image)], { type: 'image/png' }),
        'audit-private-city.png',
      );
    return data;
  };
  const { draft, version } = await read();
  const manual = draft.cities[1].id;
  await h.call(
    other,
    'POST',
    endpoint,
    form(version, 'upload', cityId),
    404,
    'NOT_FOUND',
  );
  await h.call(
    actor,
    'POST',
    endpoint,
    form(version, 'upload', randomUUID()),
    400,
    'VALIDATION_ERROR',
  );
  await h.call(
    actor,
    'POST',
    endpoint,
    form(version + 1, 'upload', cityId),
    409,
    'CONFLICT',
  );
  assert.equal(keys.length, 0);
  const change = (v: number, action: string, city?: string) =>
    h.call<Result>(actor, 'POST', endpoint, form(v, action, city));
  const custom = await change(version, 'upload', cityId);
  assert.deepEqual(custom.customCityIds, [cityId]);
  assert(keys.some((key) => key.endsWith('/thumbnail.webp')));
  const asset = new URL(custom.images[cityId]).pathname.split('/')[3];
  assert.deepEqual(
    await h.db.query('SELECT 1 FROM trip_card_images WHERE asset_id=$1', [
      asset,
    ]),
    [],
  );
  const library = new FormData();
  library.set(
    'file',
    new Blob([new Uint8Array(image)], { type: 'image/png' }),
    'resource.png',
  );
  const photo = await h.call<{ imageId: string; url: string }>(
    root,
    'POST',
    base + '/images',
    library,
    201,
  );
  await setLibrary(photo.imageId);
  draft.guests = [{ id: randomUUID(), name: 'test' }];
  draft.summary = '测试';
  draft.days[0].highlight = '测试';
  for (const city of draft.cities) city.intro = '测试';
  const saved = await h.call<Result>(actor, 'PUT', path, {
    draft,
    version: custom.version,
  });
  assert.deepEqual(saved.customCityIds, [cityId]);
  const unchanged = await change(saved.version, 'sync');
  assert.deepEqual(unchanged.images, custom.images);
  assert.equal(unchanged.updatedCount, 0);
  assert.equal(unchanged.version, saved.version);
  await h.call(
    actor,
    'POST',
    path + '/publish',
    { version: saved.version },
    202,
  );
  let link: string | null = null;
  for (let i = 0; i < 50 && !link; i++) {
    link = (await read()).link;
    if (!link) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert(link);
  const restored = await change(saved.version, 'reset', cityId);
  assert.deepEqual(restored.images, { [cityId]: photo.url });
  assert.deepEqual(restored.customCityIds, []);
  const token = new URL(link).hash.slice(1);
  const guest = await h.call<{ images: Result['images']; session: string }>(
    undefined,
    'POST',
    '/my-trip/verify',
    {
      token,
      name: 'test',
    },
  );
  assert.deepEqual(guest.images, custom.images);
  assert(!('customCityIds' in guest));
  const ossPath = '/system/oss/resources/' + asset;
  const item = await h.call<{ referenceCount: number; version: number }>(
    root,
    'GET',
    ossPath,
  );
  assert.equal(item.referenceCount, 1);
  await h.call(
    root,
    'DELETE',
    ossPath + '?version=' + item.version,
    undefined,
    409,
    'CONFLICT',
  );
  const manualPhoto = await change(restored.version, 'upload', manual);
  const cleared = await change(manualPhoto.version, 'reset', manual);
  assert(!cleared.images[manual]);
  const next = await h.call<{ imageId: string; url: string }>(
    root,
    'POST',
    base + '/images',
    library,
    201,
  );
  await setLibrary(next.imageId);
  const synced = await change(cleared.version, 'sync');
  assert.equal(synced.updatedCount, 1);
  assert.deepEqual(synced.images, { [cityId]: next.url });
  await setLibrary(null);
  assert.deepEqual(
    (await change(synced.version, 'sync')).images,
    synced.images,
  );
  await h.call(
    actor,
    'POST',
    path + '/publish',
    { version: synced.version },
    202,
  );
  for (let i = 0; i < 50; i++) {
    const state = await h.call<{ publishedVersion: number; link: string }>(
      actor,
      'GET',
      path,
    );
    assert.equal(state.link, link);
    if (state.publishedVersion === synced.version) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const refreshed = await h.call<{ images: Result['images'] }>(
    undefined,
    'POST',
    '/my-trip/read',
    { token, session: guest.session },
  );
  assert.deepEqual(refreshed.images, synced.images);
  assert.equal(
    (await h.call<{ referenceCount: number }>(root, 'GET', ossPath))
      .referenceCount,
    0,
  );
  const logs = await h.db.query<AuditRow[]>(
    "SELECT * FROM operation_logs WHERE action='更新行程卡片城市图片'",
  );
  assert(
    logs.some(
      (row) =>
        row.result === 'success' && detail(row).version === synced.version,
    ),
  );
  assert(!JSON.stringify(logs).includes('audit-private-city'));
  assert(!JSON.stringify(logs).includes('media.example.test'));

  // The same attraction on two days has two independently editable photos.
  const attractionId = randomUUID();
  const setAttraction = (imageId: string | null, status = 'enabled') =>
    h.db.query(
      `UPDATE website_config_versions v SET config=jsonb_set(v.config,'{attractions}',$1::jsonb)
       FROM website_config_current c WHERE c.business_unit='website' AND c.version=v.version`,
      [
        JSON.stringify([
          {
            id: attractionId,
            cityId,
            nameZh: '测试景点',
            descriptionZh: '',
            status,
            imageId,
          },
        ]),
      ],
    );
  await setAttraction(null);
  const card = await h.call(
    actor,
    'POST',
    base,
    {
      requestId: randomUUID(),
      ownerId: actor.id,
      operatorId: actor.id,
      customerName: 'visit',
      title: 'test',
      pax: 1,
      startDate: '2099-01-01',
      days: [1, 2].map(() => ({
        cities: [{ id: cityId, name: '昆明' }],
        attractionIds: [attractionId],
      })),
    },
    201,
  );
  const visitPath = base + '/' + card.id;
  const visitEndpoint = visitPath + '/visit-images';
  type VisitResult = Result & { customVisitIds: string[] };
  const visitRead = () =>
    h.call<VisitResult & { draft: CardContent; link: string | null }>(
      actor,
      'GET',
      visitPath,
    );
  const visitForm = (v: number, action: string, eventId?: string) => {
    const body = form(v, action);
    if (eventId) body.set('eventId', eventId);
    return body;
  };
  const visitChange = (v: number, action: string, eventId?: string) =>
    h.call<VisitResult>(
      actor,
      'POST',
      visitEndpoint,
      visitForm(v, action, eventId),
    );
  const initial = await visitRead();
  const content = initial.draft;
  const [first, second] = content.days.map((day) => day.events[0].id);
  const free = randomUUID();
  const meal = randomUUID();
  content.days[0].events.push(
    { ...content.days[0].events[0], id: free },
    { ...content.days[0].events[0], id: meal, kind: 'meal' },
  );
  content.guests = draft.guests;
  content.summary = 'test';
  content.cities[0].intro = 'test';
  for (const day of content.days) day.highlight = 'test';
  const before = await h.call<VisitResult>(actor, 'PUT', visitPath, {
    draft: content,
    version: initial.version,
  });
  const v = before.version;
  const putCount = keys.length;
  await h.call(
    other,
    'POST',
    visitEndpoint,
    visitForm(v, 'upload', first),
    404,
    'NOT_FOUND',
  );
  await h.call(
    actor,
    'POST',
    visitEndpoint,
    visitForm(v + 1, 'upload', first),
    409,
    'CONFLICT',
  );
  for (const target of [meal, cityId, randomUUID()])
    await h.call(
      actor,
      'POST',
      visitEndpoint,
      visitForm(v, 'upload', target),
      400,
      'VALIDATION_ERROR',
    );
  assert.equal(keys.length, putCount);
  const direct = await visitChange(v, 'upload', first);
  const own = direct.images[first];
  const fileId = new URL(own).pathname.split('/')[3];
  assert.deepEqual(
    await h.db.query('SELECT 1 FROM trip_card_images WHERE asset_id=$1', [
      fileId,
    ]),
    [],
  );
  assert.deepEqual(direct.customVisitIds, [first]);
  await setAttraction(photo.imageId);
  const batch = await visitChange(direct.version, 'sync');
  assert.equal(batch.updatedCount, 1);
  assert.deepEqual(batch.images, { [first]: own, [second]: photo.url });
  assert.equal(
    (await visitChange(batch.version, 'sync')).version,
    batch.version,
  );
  await setAttraction(next.imageId, 'disabled');
  assert.equal((await visitChange(batch.version, 'sync')).updatedCount, 0);
  await setAttraction(next.imageId);
  const replaced = await visitChange(batch.version, 'sync');
  assert.deepEqual(replaced.images, { [first]: own, [second]: next.url });
  await h.call(
    actor,
    'POST',
    visitPath + '/publish',
    { version: replaced.version },
    202,
  );
  let visitLink: string | null = null;
  for (let i = 0; i < 50 && !visitLink; i++) {
    visitLink = (await visitRead()).link;
    if (!visitLink) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert(visitLink);
  const reset = await visitChange(replaced.version, 'reset', first);
  assert.deepEqual(reset.images, { [first]: next.url, [second]: next.url });
  const view = await h.call<VisitResult>(undefined, 'POST', '/my-trip/verify', {
    token: new URL(visitLink).hash.slice(1),
    name: 'test',
  });
  assert.deepEqual(view.images, replaced.images);
  assert(
    !('customVisitIds' in view) && !JSON.stringify(view).includes(attractionId),
  );
  const refs = async (file: string) =>
    (
      await h.call<{ referenceCount: number }>(
        root,
        'GET',
        '/system/oss/resources/' + file,
      )
    ).referenceCount;
  assert.equal(await refs(fileId), 1);
  const uploaded = await visitChange(reset.version, 'upload', free);
  const freeAsset = new URL(uploaded.images[free]).pathname.split('/')[3];
  assert.equal(await refs(freeAsset), 1);
  content.days[0].events = content.days[0].events.filter(
    (event) => event.id !== free,
  );
  const trimmed = await h.call<VisitResult>(actor, 'PUT', visitPath, {
    draft: content,
    version: uploaded.version,
  });
  assert.deepEqual(trimmed.customVisitIds, []);
  assert.deepEqual(trimmed.images, reset.images);
  assert.equal(await refs(freeAsset), 0);
  const visitLogs = await h.db.query<AuditRow[]>(
    "SELECT * FROM operation_logs WHERE action='更新行程卡片景点图片'",
  );
  assert(
    visitLogs.some(
      (row) =>
        row.result === 'success' && detail(row).version === uploaded.version,
    ),
  );
  assert(!JSON.stringify(visitLogs).includes('media.example.test'));
}

async function main() {
  const retryDir = await mkdtemp(join(tmpdir(), 'sunrise-audit-test-'));
  process.env.OPERATION_LOG_RETRY_DIR = retryDir;
  const h = new IsolationHarness(
    { FEISHU_WEB_BASE_URL: 'https://example.invalid' },
    { operationAudit: true, tripCards: true },
  );
  try {
    await h.start();
    const migration = new AuditOperationOutcomes1796256018000();
    const qr = h.db.createQueryRunner();
    const legacyId = randomUUID();
    try {
      await qr.startTransaction();
      const humanOnly = new DisableAutomaticOperationLogs1796256019000();
      await humanOnly.down(qr);
      await migration.down(qr);
      await qr.query(
        "INSERT INTO operation_logs(id,category,action,success,actor_name,scope) VALUES ($1,'user','历史操作',true,'',null)",
        [legacyId],
      );
      await migration.up(qr);
      await humanOnly.up(qr);
      await qr.commitTransaction();
    } finally {
      await qr.release();
    }
    const admin = await h.actor('headquarters', 'ADMIN');
    const base = '/system/operation-logs';
    const post = base + '/client-events';
    const rows = () =>
      h.db.query<AuditRow[]>('SELECT * FROM operation_logs ORDER BY time,id');
    const root = await h.actor('headquarters', 'ROOT');
    const menuPath = '/system/menu-permissions';
    const catalog = await h.call<{
      roles: { code: string; version: number; menuKeys: string[] }[];
    }>(root, 'GET', menuPath);
    const config = catalog.roles.find((role) => role.code === 'COORDINATOR')!;
    const updated = await h.call<{ version: number }>(
      root,
      'PUT',
      menuPath + '/COORDINATOR',
      { version: config.version, menuKeys: config.menuKeys },
      200,
      'SUCCESS',
      false,
    );
    await h.call(root, 'PUT', menuPath + '/COORDINATOR', {
      version: updated.version,
      menuKeys: config.menuKeys,
    });
    const menuLogs = (await rows()).filter((r) => r.action === '配置菜单权限');
    assert.equal(menuLogs.length, 1);
    assert.equal(menuLogs[0].actor_id, root.id);
    assert.equal(detail(menuLogs[0]).roleCode, 'COORDINATOR');
    // Updating coordinator permissions expires existing coordinator sessions.
    const user = await h.actor('shengxu');
    await h.call(user, 'GET', '/auth/me');
    await h.call(undefined, 'GET', base, undefined, 401, 'AUTH_TOKEN_INVALID');
    await h.call(user, 'GET', base, undefined, 403, 'AUTH_FORBIDDEN');
    await h.call(
      user,
      'POST',
      '/auth/switch-account',
      { targetUserId: randomUUID() },
      403,
      'AUTH_FORBIDDEN',
    );
    const event = {
      eventId: randomUUID(),
      page: 'InquiryList',
      action: 'cancel',
      result: 'cancelled',
      occurredAt: new Date().toISOString(),
    };
    await h.call(
      user,
      'POST',
      post,
      { ...event, eventId: randomUUID() },
      204,
      'SUCCESS',
      false,
    );
    const beforeBrowsing = (await rows()).length;
    for (const action of [
      'navigate',
      'refresh',
      'filter',
      'sort',
      'paginate',
      'tab',
      'expand',
      'select',
      'open',
      'close',
      'layout',
      'language',
      'theme',
      'validate',
    ]) {
      await h.call(
        user,
        'POST',
        post,
        {
          ...event,
          eventId: randomUUID(),
          action,
          result: 'success',
        },
        204,
      );
    }
    assert.equal((await rows()).length, beforeBrowsing);
    await h.call(
      undefined,
      'POST',
      post,
      {
        ...event,
        eventId: randomUUID(),
        page: 'Login',
        action: 'select',
        value: 'shengxu',
      },
      204,
    );
    for (const page of ['Login', 'InquiryItineraries']) {
      await h.call(
        page === 'Login' ? undefined : user,
        'POST',
        post,
        {
          ...event,
          eventId: randomUUID(),
          page,
          action: 'validate',
          result: 'failure',
        },
        204,
      );
    }
    assert.equal((await rows()).length, beforeBrowsing);
    await Promise.all([
      h.call(user, 'POST', post, event, 204),
      h.call(user, 'POST', post, event, 204),
    ]);
    await h.call(
      user,
      'POST',
      post,
      {
        ...event,
        actorName: 'forged',
        scope: 'headquarters',
        detail: 'audit-sensitive-test',
      },
      400,
      'VALIDATION_ERROR',
    );
    await h.call(
      undefined,
      'POST',
      post,
      {
        ...event,
        page: 'Login',
        action: 'language',
        result: 'success',
        value: 'en',
      },
      204,
    );
    await h.call(undefined, 'POST', post, event, 401, 'AUTH_TOKEN_INVALID');
    assert.equal((await rows()).length, beforeBrowsing + 1);
    await h.call(
      undefined,
      'POST',
      post,
      {
        ...event,
        eventId: randomUUID(),
        page: 'Unavailable',
        action: 'retry',
      },
      204,
    );
    const rejectedCredential = await fetch(h.url + post, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer invalid-fixture',
      },
      body: JSON.stringify({ ...event, page: 'Login', action: 'open' }),
    });
    assert.equal(rejectedCredential.status, 401);
    const invalid = await fetch(h.url + post, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"broken',
    });
    assert.equal(invalid.status, 400);
    const data = await rows();
    for (const row of data.filter((r) => r.id !== legacyId)) {
      assert(
        row.time instanceof Date &&
          row.actor_name &&
          row.scope &&
          row.category &&
          row.action &&
          row.result &&
          Object.keys(detail(row)).length,
      );
    }
    assert(
      data.some(
        (r) =>
          r.action === '登录' &&
          r.actor_id === user.id &&
          r.scope === 'shengxu',
      ),
    );
    assert(
      !data.some(
        (r) => r.action.includes('当前身份') || r.action.includes('查看列表'),
      ),
    );
    assert.equal(
      data.filter((r) => r.action === '切换账号' && r.result === 'denied')
        .length,
      1,
    );
    assert.equal(
      data.filter((r) => r.category === 'client' && r.actor_id === user.id)
        .length,
      1,
    );
    assert(!data.some((r) => r.action === '接口路由或请求解析失败'));
    assert(!JSON.stringify(data).includes('audit-sensitive-test'));
    type Page = {
      list: { id: string; result: string }[];
      total: number;
      snapshotAt: string;
    };
    const page = await h.call<Page>(admin, 'GET', base + '?pageSize=1');
    const second = await h.call<Page>(
      admin,
      'GET',
      base +
        '?page=2&pageSize=1&snapshotAt=' +
        encodeURIComponent(page.snapshotAt),
    );
    assert.equal(second.total, page.total);
    assert.notEqual(second.list[0].id, page.list[0].id);
    const legacy = await h.call<Page>(admin, 'GET', base + '?pageSize=100');
    assert.equal(legacy.list.find((r) => r.id === legacyId)?.result, 'success');
    assert.equal(data.find((r) => r.id === legacyId)?.scope, null);
    // Real worker transitions still persist in their domain tables.
    const account = randomUUID(),
      id = randomUUID();
    await h.db.query(
      "INSERT INTO whatsapp_accounts(id,space_id,waba_id,phone) VALUES ($1,'iso','iso','iso')",
      [account],
    );
    await h.db.query(
      "INSERT INTO whatsapp_events(id,account_id,event_key,payload,kind) VALUES ($1,$2,'audit-fixture','{}','inbound')",
      [id, account],
    );
    await h.db.query(
      "UPDATE whatsapp_events SET state='pending',attempts=attempts+1 WHERE id=$1",
      [id],
    );
    await h.db.query(
      "UPDATE whatsapp_events SET state='done',attempts=attempts+1 WHERE id=$1",
      [id],
    );
    await h.db.query("UPDATE whatsapp_events SET state='done' WHERE id=$1", [
      id,
    ]);
    await assert.rejects(
      h.db.transaction(async (manager) => {
        await manager.query(
          "UPDATE whatsapp_events SET state='failed' WHERE id=$1",
          [id],
        );
        throw new Error('isolated rollback');
      }),
      /isolated rollback/,
    );
    const jobs = (await rows()).filter(
      (r) => r.actor_name === '系统任务' && detail(r).recordId === id,
    );
    assert.equal(jobs.length, 0);
    await verifyOtherJobs(h, account, user);
    await verifyTripCardLogs(h, admin);
    await verifyCityImages(h, root);
    await verifyManualOperators(h);
    const durableId = randomUUID(),
      happenedAt = new Date('2026-11-01T12:00:00Z');
    await h.db
      .query(`CREATE FUNCTION test_audit_unavailable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.action='isolated-journal-test' THEN RAISE EXCEPTION 'isolated failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER test_unavailable BEFORE INSERT ON operation_logs FOR EACH ROW EXECUTE FUNCTION test_audit_unavailable()`);
    await h.get(OperationLogsService).append([
      {
        id: durableId,
        time: happenedAt,
        category: 'client',
        action: 'isolated-journal-test',
        scope: 'shengxu',
        actorId: null,
        actorName: 'isolated-user',
        success: true,
        result: 'success',
        detail: '{"source":"client"}',
        ip: null,
      },
    ]);
    assert((await readdir(retryDir)).some((name) => name.endsWith('.json')));
    await h.db.query('DROP TRIGGER test_unavailable ON operation_logs');
    const restarted = new OperationLogsService(
      h.db.getRepository(OperationLogEntity),
    );
    restarted.onModuleInit();
    await restarted.onModuleDestroy();
    assert.equal((await readdir(retryDir)).length, 0);
    const restored = await h.db
      .getRepository(OperationLogEntity)
      .findOneByOrFail({ id: durableId });
    assert.equal(restored.time.toISOString(), happenedAt.toISOString());
    process.stdout.write(
      `PASS: isolated upgrade, ${h.requests + 2} HTTP calls, seven fields, deduplication, rejected requests, pagination, nine silent worker tables and durable replay.\n`,
    );
  } finally {
    await h.close();
    await rm(retryDir, { recursive: true, force: true });
  }
}
void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
