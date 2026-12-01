import assert from 'node:assert/strict';
import { IsolationHarness } from './business-isolation.harness';
import type { AuthTokens } from '../src/auth/auth.types';

const h = new IsolationHarness();

async function main() {
  await h.start();
  const manager = await h.actor('website', 'BUSINESS_MANAGER');
  const target = await h.actor(
    'website',
    'COORDINATOR',
    'both',
    undefined,
    'session_test',
  );
  const outside = await h.actor('linxi');
  const root = await h.actor('headquarters', 'ROOT', null, undefined, 'mango');
  const path = (id: string) => `/users/${id}/force-logout`;
  const login = () =>
    h.call<AuthTokens>(undefined, 'POST', '/auth/login', {
      username: 'session_test',
      password: 'isolation-fixture-password',
      scope: target.scope,
    });
  const devices = [await login(), await login()];
  await h.call(
    target,
    'POST',
    path(manager.id),
    undefined,
    403,
    'AUTH_FORBIDDEN',
  );
  await h.call(
    manager,
    'POST',
    path(outside.id),
    undefined,
    404,
    'USER_NOT_FOUND',
  );
  await h.call(root, 'POST', path(root.id), undefined, 404, 'USER_NOT_FOUND');
  await h.call(manager, 'POST', path(target.id), undefined, 204);
  await h.call(manager, 'POST', path(target.id), undefined, 204);
  for (const { accessToken, refreshToken } of devices) {
    await h.call(
      { ...target, token: accessToken },
      'GET',
      '/auth/me',
      undefined,
      401,
      'AUTH_TOKEN_INVALID',
    );
    await h.call(
      undefined,
      'POST',
      '/auth/refresh',
      { refreshToken },
      401,
      'AUTH_REFRESH_TOKEN_INVALID',
    );
  }
  await h.call(outside, 'GET', '/auth/me');
  const fresh = await login();
  assert.equal(
    (await h.call({ ...target, token: fresh.accessToken }, 'GET', '/auth/me'))
      .id,
    target.id,
  );
  console.log(
    'PASS force logout: scoped access, all devices, refresh rejection, repeat request and password sign-in',
  );
}

void main().finally(() => h.close());
