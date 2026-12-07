import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { IsolationHarness, type Actor } from './business-isolation.harness';
import type { AuthenticatedUser } from '../src/auth/auth.types';

const h = new IsolationHarness({}, { mail: true });
const assign = 'mail:thread:assign';

async function main() {
  const legacyUser = randomUUID(),
    legacyIdentity = randomUUID(),
    legacySession = randomUUID();
  await h.start({
    from: 1796256032000,
    seed: async () => {
      await h.db.query(
        "INSERT INTO users(id,username,password_hash,nickname,english_name,tour_code) VALUES($1,'legacy_acl','unused','legacy','Legacy','ACL0')",
        [legacyUser],
      );
      await h.db.query(
        "INSERT INTO user_identities(id,user_id,username,scope) VALUES($1,$2,'legacy_acl','headquarters')",
        [legacyIdentity, legacyUser],
      );
      await h.db.query(
        "INSERT INTO auth_account_sessions(id,user_id,identity_id,refresh_token_hash,expires_at) VALUES($1,$2,$3,'old',now()+interval '1 day')",
        [legacySession, legacyUser, legacyIdentity],
      );
    },
  });
  const [session] = await h.db.query<
    { access_settings: Record<string, boolean> }[]
  >('SELECT access_settings FROM auth_account_sessions WHERE id=$1', [
    legacySession,
  ]);
  assert.deepEqual(session.access_settings, {});
  const [origin] = await h.db.query<{ origin_user_id: string }[]>(
    'SELECT origin_user_id FROM auth_account_sessions WHERE id=$1',
    [legacySession],
  );
  assert.equal(origin.origin_user_id, legacyUser);
  assert.equal((await h.db.runMigrations()).length, 0);
  const mango = await h.actor('headquarters', 'ROOT', null, undefined, 'mango');
  const boss = await h.actor(
    'headquarters',
    'BOSS',
    null,
    undefined,
    'sunrise',
  );
  const other = await h.actor('headquarters', 'ROOT');
  const hou = await h.actor(
    'website',
    'BUSINESS_MANAGER',
    null,
    undefined,
    'houyue',
  );
  const chen = await h.actor(
    'website',
    'BUSINESS_MANAGER',
    null,
    undefined,
    'chenyong',
  );
  const me = (actor: Actor) =>
    h.call<AuthenticatedUser>(actor, 'GET', '/auth/me');
  const login = async (account: Actor, username: string) => {
    const tokens = await h.call<{ accessToken: string; refreshToken: string }>(
      undefined,
      'POST',
      '/auth/login',
      {
        username,
        password: 'isolation-fixture-password',
        scope: account.scope,
      },
    );
    return {
      ...account,
      token: tokens.accessToken,
      refresh: tokens.refreshToken,
    };
  };
  const path = (actor: Actor) => '/system/identity-access/' + actor.identityId;
  const set = (
    actor: Actor,
    version: number,
    settings: Record<string, boolean>,
  ) => h.call(mango, 'PUT', path(actor), { version, settings });
  for (const unauthorized of [other, boss, hou]) {
    assert(
      !(await me(unauthorized)).permissions.includes(
        'sys:identity-access:manage',
      ),
    );
    await h.call(
      unauthorized,
      'GET',
      path(boss),
      undefined,
      403,
      'AUTH_FORBIDDEN',
    );
    await h.call(
      unauthorized,
      'PUT',
      path(boss),
      { version: 0, settings: {} },
      403,
      'AUTH_FORBIDDEN',
    );
  }
  const old = await login(boss, 'sunrise');
  const before = await me(old);
  assert(!before.allowedRoutes?.includes('MailInbox'));
  assert(before.permissions.includes('ledger:direct:create'));
  assert(before.permissions.includes('sys:dict:list'));
  for (const code of [
    'sys:dict:update',
    'ledger:direct:update',
    'ledger:direct:delete',
    'sys:oss:list',
    'sys:operation-log:list',
  ])
    assert(!before.permissions.includes(code), code);
  await h.call(
    mango,
    'PUT',
    path(boss),
    { version: 0, settings: { 'sys:identity-access:manage': true } },
    400,
    'VALIDATION_ERROR',
  );
  await set(boss, 0, {
    'page:mail-inbox': true,
    'sys:dict:update': true,
    'page:whatsapp-inbox': true,
  });
  await h.call(
    mango,
    'PUT',
    path(boss),
    { version: 0, settings: {} },
    409,
    'CONFLICT',
  );
  await h.call(
    undefined,
    'POST',
    '/auth/refresh',
    { refreshToken: old.refresh },
    401,
    'AUTH_REFRESH_TOKEN_INVALID',
  );
  const enabled = await login(boss, 'sunrise');
  const current = await me(enabled);
  assert(current.allowedRoutes?.includes('MailInbox'));
  assert(current.allowedRoutes?.includes('WhatsappInbox'));
  assert(current.formAccess?.viewAllWhatsapp);
  assert(!current.permissions.includes('whatsapp:conversation:assign'));
  assert(current.permissions.includes('sys:dict:update'));
  assert(!current.permissions.includes('mail:message:send'));
  await h.call(enabled, 'GET', '/mail/threads?view=all');
  await h.call(
    enabled,
    'GET',
    '/mail/owners',
    undefined,
    403,
    'AUTH_FORBIDDEN',
  );
  await set(boss, 1, {});
  await h.call(
    enabled,
    'GET',
    '/auth/me',
    undefined,
    401,
    'AUTH_TOKEN_INVALID',
  );
  assert.deepEqual(
    (await me(await login(boss, 'sunrise'))).allowedRoutes,
    before.allowedRoutes,
  );
  await set(hou, 0, { [assign]: true });
  await set(chen, 0, { [assign]: false });
  await h.call(hou, 'GET', '/auth/me', undefined, 401, 'AUTH_TOKEN_INVALID');
  const authorized = await login(hou, 'houyue');
  const denied = await login(chen, 'chenyong');
  assert((await me(authorized)).permissions.includes(assign));
  assert(!(await me(denied)).permissions.includes(assign));
  await h.call(authorized, 'GET', '/mail/owners');
  await h.call(denied, 'GET', '/mail/owners', undefined, 403, 'AUTH_FORBIDDEN');
  const first = await h.actor('website');
  const second = await h.actor('website');
  const [thread] = await h.db.query<{ id: string }[]>(
    "INSERT INTO mail_threads(mailbox,subject,customer_email,last_at,has_inbound) VALUES('inbox@example.test','Access test','customer@example.test',now(),true) RETURNING id",
  );
  await h.db.query(
    `INSERT INTO mail_messages(thread_id,direction,state,subject,sender)
     VALUES ($1,'inbound','received','Access test','{"email":"customer@example.test"}')`,
    [thread.id],
  );
  const threadPath = '/mail/threads/' + thread.id;
  await h.call(
    denied,
    'POST',
    threadPath + '/assign',
    { ownerId: first.id, version: 1 },
    403,
    'AUTH_FORBIDDEN',
  );
  await h.call(
    authorized,
    'POST',
    threadPath + '/assign',
    { ownerId: first.id, version: 1 },
    201,
  );
  await h.call(
    authorized,
    'POST',
    threadPath + '/assign',
    { ownerId: second.id, version: 2 },
    201,
  );
  const [inquiry] = await h.db.query<{ id: string }[]>(
    `INSERT INTO website_inquiries(id,code,business_unit,customer_name,planned_days,requirements,owner_id,owner,status) VALUES(gen_random_uuid(),'ACL-TEST','website','Test',1,'Test',$1,'Owner','new') RETURNING id`,
    [second.id],
  );
  await h.db.query('UPDATE mail_threads SET inquiry_id=$2 WHERE id=$1', [
    thread.id,
    inquiry.id,
  ]);
  await h.call(
    denied,
    'POST',
    '/website/inquiries/' + inquiry.id + '/transfer',
    { ownerId: first.id, version: 1, reason: 'test' },
    403,
    'AUTH_FORBIDDEN',
  );
  const button = await h.call<{ canAssign: boolean }>(
    authorized,
    'GET',
    threadPath,
  );
  assert(button.canAssign);
  await h.call(
    authorized,
    'POST',
    '/website/inquiries/' + inquiry.id + '/transfer',
    { ownerId: first.id, version: 1, reason: 'test' },
    201,
  );
  const [owners] = await h.db.query<{ mail: string; inquiry: string }[]>(
    'SELECT mt.owner_id AS mail,i.owner_id AS inquiry FROM mail_threads mt JOIN website_inquiries i ON i.id=mt.inquiry_id WHERE mt.id=$1',
    [thread.id],
  );
  assert.equal(owners.mail, first.id);
  assert.equal(owners.inquiry, first.id);
  const linked = await h.actor('linxi');
  const [group] = await h.db.query<{ id: string }[]>(
    'INSERT INTO account_link_groups DEFAULT VALUES RETURNING id',
  );
  await h.db.query(
    'UPDATE users SET account_link_id=$1 WHERE id=ANY($2::uuid[])',
    [group.id, [linked.id, hou.id]],
  );
  const switched = await h.call<{ accessToken: string }>(
    linked,
    'POST',
    '/auth/switch-account',
    { targetUserId: hou.id },
  );
  const switchedUser = await me({ ...hou, token: switched.accessToken });
  assert.equal(switchedUser.identityId, hou.identityId);
  assert(switchedUser.permissions.includes(assign));
  const switchedBack = await h.call<{ accessToken: string }>(
    { ...hou, token: switched.accessToken },
    'POST',
    '/auth/switch-account',
    { targetUserId: linked.id },
  );
  assert(
    !(
      await me({ ...linked, token: switchedBack.accessToken })
    ).permissions.includes(assign),
  );
  console.log(
    'Identity permissions, signed sessions and boss login passed:',
    h.requests,
    'requests',
  );
}
main()
  .finally(() => h.close())
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
