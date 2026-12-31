import type { AuthenticatedUser } from './auth.types';

export const BOSS_USERNAMES = ['sunrise', 'murphy'];
export const RESERVED_USERNAMES = [...BOSS_USERNAMES, 'mango'];

/** Reserved account privileges require the enabled headquarters ROOT identity. */
export function isFullAdministrator(
  actor: Pick<AuthenticatedUser, 'username' | 'scope' | 'roles'>,
): boolean {
  return (
    actor.username === 'mango' &&
    actor.scope === 'headquarters' &&
    actor.roles.includes('ROOT') &&
    !isHeadquartersBoss(actor)
  );
}

type AccessIdentity = Pick<AuthenticatedUser, 'scope' | 'roles'>;

export function isHeadquartersBoss({ scope, roles }: AccessIdentity): boolean {
  return scope === 'headquarters' && roles.includes('BOSS');
}

export function isReservedBoss(
  actor: Pick<AuthenticatedUser, 'username' | 'scope' | 'roles'>,
): boolean {
  return isHeadquartersBoss(actor) && BOSS_USERNAMES.includes(actor.username);
}

/** Headquarters-wide inquiry, tour and ledger creation responsibilities. */
export function isHeadquartersBusinessAdmin(actor: AccessIdentity): boolean {
  return (
    isHeadquartersBoss(actor) ||
    (actor.scope === 'headquarters' && actor.roles.includes('ROOT'))
  );
}

export const BOSS_DENIED_PERMISSIONS = [
  'website:customer:list',
  'website:customer:update',
  'website:ai-review:list',
  'website:ai-review:manage',
  'sys:oss:list',
  'sys:oss:create',
  'sys:oss:update',
  'sys:oss:delete',
  'sys:operation-log:list',
  'website:visit:list',
  'website:visit:export',
  'sys:menu-permission:list',
  'sys:menu-permission:update',
  'sys:account-link:manage',
  'sys:dict:create',
  'sys:dict:update',
  'sys:dict:delete',
  'sys:dict-item:create',
  'sys:dict-item:update',
  'sys:dict-item:delete',
  'sys:business-dictionary:create',
  'sys:business-dictionary:update',
  'sys:business-dictionary:delete',
];
