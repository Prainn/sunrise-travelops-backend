import {
  isFullAdministrator,
  isHeadquartersBoss,
} from '../auth/account-access';
import { effectiveAccountPermissions } from '../auth/identity-permissions';
import { PERMISSION_DEFINITIONS } from '../auth/permissions';
import type { AuthenticatedUser } from '../auth/auth.types';
import type { UserIdentityEntity } from '../users/user-identity.entity';
import { MENU_GROUPS } from './menu-definitions';

export type AccessSettings = Record<string, boolean>;
export const MANAGE_IDENTITY_ACCESS = 'sys:identity-access:manage';

export function identityDefaults(identity: UserIdentityEntity) {
  const roles = identity.roles
    .filter((role) => role.isEnabled)
    .map((role) => role.code);
  const { scope, username, coordinatorDuty } = identity;
  const permissions = effectiveAccountPermissions(
    scope,
    roles,
    coordinatorDuty,
    username,
  );
  const eligible = new Set(permissions);
  if (isHeadquartersBoss({ scope, roles })) {
    for (const code of Object.keys(PERMISSION_DEFINITIONS)) eligible.add(code);
  } else if (scope === 'website' && roles.includes('BUSINESS_MANAGER')) {
    eligible.add('mail:thread:assign');
  }
  eligible.delete(MANAGE_IDENTITY_ACCESS);
  return { roles, permissions, eligible };
}

export function resolveIdentityAccess(
  identity: UserIdentityEntity,
  roleMenuKeys: string[],
  settings: AccessSettings,
) {
  const { roles, permissions, eligible } = identityDefaults(identity);
  const actions = new Set(permissions);
  const menus = new Set(roleMenuKeys);
  const nodes = MENU_GROUPS.flatMap((group) => group.children).filter((item) =>
    item.scopes.includes(identity.scope),
  );
  for (const item of nodes) {
    const value = settings['page:' + item.menuKey];
    if (value === false) menus.delete(item.menuKey);
    if (value !== true || !item.permissions.some((code) => eligible.has(code)))
      continue;
    menus.add(item.menuKey);
    // Page access can supply a read prerequisite only. Writes always need an action grant.
    for (const code of item.permissions)
      if (code.endsWith(':list') && eligible.has(code)) actions.add(code);
  }
  for (const code of eligible) {
    if (settings[code] === true) actions.add(code);
    if (settings[code] === false) actions.delete(code);
  }
  if (
    isFullAdministrator({
      scope: identity.scope,
      username: identity.username,
      roles,
    })
  )
    actions.add(MANAGE_IDENTITY_ACCESS);
  return { permissions: [...actions], menuKeys: [...menus] };
}

export function accessNavigation(
  actor: Pick<
    AuthenticatedUser,
    'permissions' | 'scope' | 'menuKeys' | 'roles'
  >,
) {
  const groups = MENU_GROUPS.map((group) => ({
    ...group,
    children: group.children.filter(
      (item) =>
        item.scopes.includes(actor.scope) &&
        actor.menuKeys.includes(item.menuKey) &&
        (item.menuKey !== 'business-groups' ||
          actor.scope === 'headquarters' ||
          actor.roles.includes('BUSINESS_MANAGER')) &&
        item.permissions.some((code) => actor.permissions.includes(code)),
    ),
  })).filter((group) => group.children.length);
  const routes = new Set([
    'Dashboard',
    'Profile',
    ...groups.flatMap((group) => group.children.map((item) => item.routeName)),
  ]);
  if (routes.has('Dict') && actor.permissions.includes('sys:dict-item:list'))
    routes.add('DictItem');
  if (routes.has('InquiryList')) {
    routes.add('InquiryLogs');
    if (actor.permissions.includes('itinerary:list'))
      routes.add('InquiryItineraries');
  }
  if (routes.has('WebsiteInquiryList')) {
    routes.add('WebsiteInquiryLogs');
    if (actor.permissions.includes('website:itinerary:list'))
      routes.add('InquiryItineraries:website');
  }
  return { groups, routes: [...routes] };
}
