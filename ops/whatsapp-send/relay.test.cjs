const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createRelay, validateConfig, carouselDiagnostic, validateSend, validateLookup, lookupMessageId } = require('./relay.cjs');

test('document send accepts only short environment-local file URLs', () => {
  const id = randomUUID();
  const link = 'https://api-dev.sunrisevacation.cn/api/whatsapp/document-transfer/' + id + '/abc123.' + 'a'.repeat(43) + '/file.pdf';
  const send = { recipient:'ZZ.synthetic', text:'', taskId:randomUUID(), document:{link,fileName:'行程.PDF'} };
  assert(validateSend(send, undefined, 'dev'));
  assert(!validateSend(send, undefined, 'prod'));
  assert(!validateSend({...send,text:'caption'}, undefined, 'dev'));
  assert(!validateSend({...send,document:{...send.document,link:link.replace('api-dev.sunrisevacation.cn','example.test')}}, undefined, 'dev'));
  assert(!validateSend({...send,document:{...send.document,link:link.replace('/file.pdf','/file.docx')}}, undefined, 'dev'));
  assert(!validateSend({...send,document:{...send.document,link:link+'?'+'x'.repeat(1024)}}, undefined, 'dev'));
});

test('relay keeps explicit supplier validation codes and suppresses request details', async () => {
  const relay = createRelay(async () => {
    throw Object.assign(new Error('private content must never leave the relay'), {code:'InvalidParameter.LinkMaxSize'});
  }, async () => {});
  await new Promise(resolve => relay.listen(0,'127.0.0.1',resolve));
  try {
    const result = await fetch('http://127.0.0.1:' + relay.address().port + '/send', {
      method:'POST', body: JSON.stringify({recipient:'ZZ.synthetic',text:'example',taskId:randomUUID()}),
    });
    assert.deepEqual(await result.json(),{status:'failed',errorCode:'InvalidParameter.LinkMaxSize'});
  } finally { await new Promise(resolve => relay.close(resolve)); }
});

test('relay restricts request shape to text/reaction sends without credential or action overrides', () => {
  const text = { recipient: 'ZZ.synthetic', text: 'hello', taskId: randomUUID() };
  assert.equal(validateSend(text), true);
  assert.equal(validateSend({ ...text, recipient: 'https://example.invalid/' }), false);
  assert.equal(validateSend({ ...text, action: 'CreateAccessKey' }), false);
  assert.equal(validateSend({ ...text, phone: '0000000001' }), false);
  assert.equal(validateSend({ ...text, text: '' }), false);
  assert.equal(validateSend({ ...text, text: 'x'.repeat(4097) }), false);
  assert.equal(validateSend({ ...text, contextMessageId: 'original-id' }), true);
  for (const contextMessageId of ['', 123, 'x'.repeat(1001)]) assert.equal(validateSend({ ...text, contextMessageId }), false);
  assert.equal(validateSend({ ...text, text: '👍', contextMessageId: 'id', reaction: { messageId: 'id', emoji: '👍' } }), false);
  for (const emoji of ['👍', '']) assert.equal(validateSend({ ...text, text: emoji, reaction: { messageId: 'wamid.synthetic-message', emoji } }), true);
  assert.equal(validateSend({ ...text, text: '👍', reaction: { messageId: 'id', emoji: '👍', endpoint: 'bad' } }), false);
  assert.equal(validateSend({ ...text, text: '👍', reaction: { messageId: '', emoji: '👍' } }), false);
});

test('relay forwards the quoted provider ID intact without exposing general SDK options', async () => {
  let received;
  const relay = createRelay(async (body) => { received = body; return { status: 'accepted', providerId: 'reply-id' }; }, async () => {});
  await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
  try {
    const body = { recipient: 'ZZ.synthetic', text: '*hello*', taskId: randomUUID(), contextMessageId: 'original-id' };
    const response = await fetch(`http://127.0.0.1:${relay.address().port}/send`, { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    assert.deepEqual(received, body);
  } finally { await new Promise((resolve) => relay.close(resolve)); }
});

test('relay exposes results and credential readiness, never retries a send after failure', async () => {
  let sends = 0;
  const relay = createRelay(async () => { sends++; throw new Error('secret'); }, async () => {});
  await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${relay.address().port}`;
  try {
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ready: true });
    assert.equal(sends, 0);
    const result = await fetch(`${base}/send`, { method: 'POST', body: JSON.stringify({ recipient: 'ZZ.synthetic', text: 'hello', taskId: randomUUID() }) });
    assert.deepEqual(await result.json(), { status: 'unknown', errorCode: 'PROVIDER_RESULT_UNKNOWN' });
    assert.equal(sends, 1);
    assert.equal((await fetch(`${base}/send`, { method: 'POST', body: '{}' })).status, 400);
    assert.equal(sends, 1);
    assert.equal((await fetch(`${base}/credentials`)).status, 404);
  } finally { await new Promise((resolve) => relay.close(resolve)); }
});


test('message lookup restricts time window and fixed-account request shape', () => {
  const body = { providerId: 'provider-id', occurredAt: Date.now() };
  assert.equal(validateLookup(body), true);
  for (const override of [{spaceId:'override'}, {phone:'override'}, {action:'SendChatappMessage'}, {occurredAt:Date.now()+120000}, {occurredAt:Date.now()-32*86400000}]) assert.equal(validateLookup({...body,...override}),false);
  assert.equal(validateSend({recipient:'ZZ.synthetic',text:'👍',taskId:randomUUID(),reaction:{messageId:'123456',emoji:'👍'}}),false);
});
test('message lookup only returns exact provider and business IDs, never guesses', async () => {
  const config = { spaceId:'space', phone:'0000000000' };
  let calls=0;
  const client = {listChatappMessageWithOptions:async req=>{
    calls++;assert.equal(req.businessNumber,config.phone);assert.equal(req.custSpaceId,config.spaceId);
    return {body:{code:'OK',data:[{messageId:'target',businessNumber:'wrong',uniqueMessageId:'wamid.wrong'},{messageId:'target',businessNumber:config.phone,uniqueMessageId:'wamid.correct'}]}};
  }};
  assert.deepEqual(await lookupMessageId(client,config,{providerId:'target',occurredAt:Date.now()}),{found:true,messageId:'wamid.correct'});
  assert.equal(calls,1);
  assert.deepEqual(await lookupMessageId(client,config,{providerId:'missing',occurredAt:Date.now()}),{found:false});
});
test('lookup endpoint cannot send and returns only the target mapping', async () => {
  let sends=0;
  const relay=createRelay(async()=>{sends++;},async()=>{},async()=>({found:true,messageId:'wamid.exact'}));
  await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));
  try{
    const response=await fetch(`http://127.0.0.1:${relay.address().port}/message-id`,{method:'POST',body:JSON.stringify({providerId:'provider',occurredAt:Date.now()})});
    assert.deepEqual(await response.json(),{found:true,messageId:'wamid.exact'});assert.equal(sends,0);
  }finally{await new Promise(resolve=>relay.close(resolve));}
});

test('image sends require configured origin/environment and matching caption', () => {
  const input = { recipient: '1234567890', taskId: '00000000-0000-4000-8000-000000000001', text: '', image: {link: 'https://media.example.test/dev/whatsapp/00000000-0000-4000-8000-000000000001/original.png', caption: ''} };
  assert.equal(validateSend(input, 'https://media.example.test', 'dev'), true);
  assert.equal(validateSend(input), false);
  assert.equal(validateSend(input, 'https://media.example.test', 'prod'), false);
  assert.equal(validateSend({...input, image: {...input.image, link: input.image.link + '?redirect=bad'}}, 'https://media.example.test', 'dev'), false);
  assert.equal(validateSend({...input, image: {...input.image, caption: 'mismatch'}}, 'https://media.example.test', 'dev'), false);
});

test('production sender requires its own socket and the media CDN', () => {
  const prod = { environment: 'prod', spaceId: 'synthetic-space', phone: '1234567890',
    roleName: 'sunrise-whatsapp-runtime', socket: '/run/sunrise-whatsapp-send-prod/send.sock',
    mediaOrigin: 'https://media.sunrisevacation.cn' };
  assert.equal(validateConfig(prod), true);
  assert.equal(validateConfig({ ...prod, socket: '/run/sunrise-whatsapp-send-dev/send.sock' }), false);
  assert.equal(validateConfig({ ...prod, mediaOrigin: 'https://example.invalid' }), false);
  const input = { recipient: '1234567890', taskId: randomUUID(), text: '',
    image: { link: prod.mediaOrigin + '/prod/whatsapp/' + randomUUID() + '/send.jpg', caption: '' } };
  assert.equal(validateSend(input, prod.mediaOrigin, prod.environment), true);
  input.image.link = input.image.link.replace('/prod/', '/dev/');
  assert.equal(validateSend(input, prod.mediaOrigin, prod.environment), false);
});

test('vehicle carousel restricts photos, descriptions and buttons', () => {
  const origin='https://media.example.test';
  const cards=[randomUUID(),randomUUID()].map((id,index)=>({
    card_index:index,type:'cta_url',header:{type:'image',image:{link:origin+'/dev/upload/'+id+'/original.jpg'}},
    ...(index?{body:{text:'Seats'}}:{}),
    action:{buttons:[{type:'quick_reply',quick_reply:{id:'vehicle_'+id,title:'This one'}}]},
  }));
  const message={recipient:'ZZ.synthetic',text:'宇通38座',taskId:randomUUID(),carousel:{type:'carousel',body:{text:'宇通38座'},action:{cards}}};
  assert(validateSend(message,origin,'dev'));
  const photo = cards[0].header.image;
  const prefix = photo.link.slice(0, -3);
  for (const invalid of ['webp', 'gif', 'png?redirect=x', 'png/other']) {
    photo.link = prefix + invalid;
    assert(!validateSend(message,origin,'dev'));
  }
  photo.link = prefix + 'png';
  assert(validateSend(message,origin,'dev'));
  assert(!validateSend(message,origin,'prod'));
  assert(!validateSend(message,'https://example.com','dev'));
  assert(!validateSend({...message,document:{}},origin,'dev'));
  cards[0].action.buttons[0].quick_reply.title='2/2';
  assert(!validateSend(message,origin,'dev'));
  cards[0].action.buttons[0].quick_reply.title='This one';
  cards[0].type='button';
  assert(!validateSend(message,origin,'dev'));
  cards[0].type='cta_url';
  cards[0].action.parameters={url:'https://example.test'};
  assert(!validateSend(message,origin,'dev'));
  delete cards[0].action.parameters;
  cards[0].action.buttons[0].type='reply';
  assert(!validateSend(message,origin,'dev'));
});

test('carousel diagnostics keep a validated request ID and fixed hints without private content', () => {
  const requestId=randomUUID();
  const error={code:'InvalidParameter.ParamError',message:'unsupported carousel button +123456789 https://private.test/secret'};
  const expected={event:'whatsapp_carousel_rejected',requestId,code:error.code,hints:['unsupported','carousel','button']};
  assert.deepEqual(carouselDiagnostic({...error,requestId}),expected);
  assert.deepEqual(carouselDiagnostic({...error,data:{RequestId:requestId}}),expected);
  assert.equal(carouselDiagnostic({requestId:'not-a-trace-id'}).requestId,null);
});
