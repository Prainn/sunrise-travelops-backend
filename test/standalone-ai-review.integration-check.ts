import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { IsolationHarness } from './business-isolation.harness';
import { MAX_DOCUMENT_BYTES } from '../src/media/media.document-format';
import { inquiryPdf } from './fixtures/inquiry-document';
import { DeepSeek } from '../src/ai-review/deepseek';

const origin = 'http://127.0.0.1';
const h = new IsolationHarness({ CORS_ORIGIN: origin }, { aiReview: true });
const endpoint = '/website/document-reviews';
function form(
  requirements: string,
  name?: string,
  bytes?: Buffer,
  requestId = randomUUID(),
) {
  const data = new FormData();
  data.append('requestId', requestId);
  data.append('requirements', requirements);
  if (name && bytes)
    data.append('file', new Blob([new Uint8Array(bytes)]), name);
  return data;
}
function stream(id: string, token: string, view: string) {
  return new Promise<number>((done, reject) => {
    const socket = new WebSocket(
      h.url.replace('http:', 'ws:') + '/website/ai-review-progress',
      { origin },
    );
    const timeout = setTimeout(() => socket.terminate(), 10000);
    socket.once('error', reject);
    socket.once('open', () =>
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          reviewId: id,
          accessToken: token,
          view,
        }),
      ),
    );
    socket.once('close', (code) => {
      clearTimeout(timeout);
      done(code);
    });
  });
}

async function main() {
  const legacy = randomUUID();
  await h.start({
    from: 1796256042000,
    seed: async () => {
      await h.db.query(
        `INSERT INTO website_ai_reviews(id,itinerary_id,inquiry_id,inquiry_code,version,inquiry_version,itinerary_title,owner_id,owner_name,actor_id,actor_name,model,prompt_version,status,steps,warnings)
      VALUES($1,gen_random_uuid(),gen_random_uuid(),'TEST',1,1,'Old review',gen_random_uuid(),'old',gen_random_uuid(),'old','deepseek-flash',1,'completed','[]','[]')`,
        [legacy],
      );
    },
  });
  assert.equal((await h.db.runMigrations()).length, 0);
  const owner = await h.actor('website'),
    other = await h.actor('website');
  const manager = await h.actor('website', 'BUSINESS_MANAGER'),
    admin = await h.actor('headquarters', 'ROOT', null, undefined, 'mango');
  const ordinary = await h.actor('linxi');
  await h.call(ordinary, 'GET', endpoint, undefined, 403, 'AUTH_FORBIDDEN');
  await h.call(owner, 'POST', endpoint, form('   '), 400, 'VALIDATION_ERROR');
  await h.call(owner, 'POST', endpoint, form('test'), 409, 'CONFLICT');
  await h.call(
    owner,
    'POST',
    endpoint,
    form('test', 'scan.pdf', inquiryPdf(false)),
    400,
    'INQUIRY_DOCUMENT_SCANNED_UNSUPPORTED',
  );
  await h.call(
    owner,
    'POST',
    endpoint,
    form('', 'large.pdf', Buffer.alloc(MAX_DOCUMENT_BYTES + 1)),
    413,
    'INQUIRY_DOCUMENT_TOO_LARGE',
  );
  await h.call(admin, 'PUT', '/website/ai-reviews/settings', {
    version: 1,
    enabled: true,
    translationEnabled: false,
    polishEnabled: false,
    suggestionEnabled: false,
    messageTranslationEnabled: false,
    prompt: '审查本次材料',
    model: 'deepseek-flash',
    apiKey: 'isolated-fixture',
  });
  const inputs: string[] = [];
  h.get(DeepSeek).complete = (_key, _model, instruction, input) => {
    assert(instruction.includes('独立提交'));
    inputs.push(input);
    return Promise.resolve({
      usage: null,
      finishReason: 'stop',
      content: JSON.stringify({
        summary: '检查结果',
        coverage: '已读提交的材料',
        warningNotes: [],
        severe: [],
        medium: [],
        minor: [],
      }),
    });
  };
  const pdf = inquiryPdf(true);
  const trailer = pdf.lastIndexOf('startxref');
  // Whitespace before startxref preserves the PDF object and xref offsets.
  const limitPdf = Buffer.concat([
    pdf.subarray(0, trailer),
    Buffer.alloc(MAX_DOCUMENT_BYTES - pdf.length, 32),
    pdf.subarray(trailer),
  ]);
  const notes = '双床'.repeat(2999) + '😀房';
  await h.call(
    owner,
    'POST',
    endpoint,
    form(notes + 'a', '行程.pdf', pdf),
    400,
    'VALIDATION_ERROR',
  );
  assert.equal(inputs.length, 0);
  const key = randomUUID();
  const submit = () =>
    h.call(
      owner,
      'POST',
      endpoint,
      form(notes, '行程.pdf', limitPdf, key),
      202,
    );
  const [first, retry] = await Promise.all([submit(), submit()]);
  assert.equal(first.id, retry.id);
  assert.equal(await stream(first.id, owner.token, 'standalone'), 1000);
  assert.equal(await stream(first.id, other.token, 'standalone'), 4403);
  assert.equal(await stream(first.id, owner.token, 'itinerary'), 4403);
  assert.equal(inputs.length, 1);
  assert(
    inputs[0].includes(notes) &&
      inputs[0].includes('First line') &&
      inputs[0].includes('行程.pdf'),
  );
  const detail = await h.call<{
    report: { summary: string };
    itineraryId: null;
  }>(owner, 'GET', endpoint + '/' + first.id);
  assert.equal(detail.report.summary, '检查结果');
  assert.equal(detail.itineraryId, null);
  assert(!('prompt' in detail));
  await h.call(
    other,
    'GET',
    endpoint + '/' + first.id,
    undefined,
    404,
    'NOT_FOUND',
  );
  await h.call(
    owner,
    'GET',
    endpoint + '/' + legacy,
    undefined,
    404,
    'NOT_FOUND',
  );
  await h.call(
    owner,
    'GET',
    '/website/itinerary-ai-reviews/' + first.id,
    undefined,
    404,
    'NOT_FOUND',
  );
  await h.call(
    owner,
    'GET',
    '/website/ai-reviews/' + first.id,
    undefined,
    403,
    'AUTH_FORBIDDEN',
  );
  await h.call(manager, 'GET', '/website/ai-reviews/' + legacy);
  await h.call(manager, 'GET', '/website/ai-reviews/' + first.id);
  const ids = [first.id];
  for (const ext of ['doc', 'docx']) {
    const bytes = readFileSync(
      resolve(__dirname, '../src/inquiries/fixtures/message.' + ext),
    );
    const row = await h.call(
      owner,
      'POST',
      endpoint,
      form('', 'test.' + ext, bytes),
      202,
    );
    assert.equal(await stream(row.id, owner.token, 'standalone'), 1000);
    ids.push(row.id);
  }
  const text = await h.call(other, 'POST', endpoint, form('仅文字'), 202);
  await h.page(other, endpoint, [text.id]);
  await h.page(owner, endpoint, ids, 2);
  const recent = await h.call<{ list: { id: string }[] }>(
    owner,
    'GET',
    endpoint + '?pageSize=1',
  );
  assert.equal(recent.list[0].id, ids.at(-1));
  assert.equal(inputs.length, 4);
  const boss = await h.actor('headquarters', 'BOSS', null, undefined, 'murphy');
  await h.call(boss, 'GET', '/website/language-tools');
  await h.call(
    boss,
    'GET',
    '/website/language-records',
    undefined,
    403,
    'AUTH_FORBIDDEN',
  );
  await h.call(
    boss,
    'GET',
    '/website/ai-reviews/settings',
    undefined,
    403,
    'AUTH_FORBIDDEN',
  );
  await h.call(
    boss,
    'GET',
    endpoint + '/' + first.id,
    undefined,
    404,
    'NOT_FOUND',
  );
  const own = await h.call(boss, 'POST', endpoint, form('检查行程'), 202);
  assert.equal(await stream(own.id, boss.token, 'standalone'), 1000);
  await h.page(boss, endpoint, [own.id]);
  console.log(
    'Standalone reviews passed migration, upload, replay, ownership, pagination, socket and report checks',
  );
}
void main()
  .finally(() => h.close())
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
