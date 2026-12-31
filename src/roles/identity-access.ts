import {
  isFullAdministrator,
  isHeadquartersBoss,
} from '../auth/account-access';
import { effectiveAccountPermissions } from '../auth/identity-permissions';
import { PERMISSION_DEFINITIONS } from '../auth/permissions';
import type { AuthenticatedUser } from '../auth/auth.types';
import type { UserIdentityEntity } from '../users/user-identity.entity';
import { MENU_GROUPS, type MenuNavigationItem } from './menu-definitions';

export type AccessSettings = Record<string, boolean>;
export const MANAGE_IDENTITY_ACCESS = 'sys:identity-access:manage';

const ordinaryInquiryPage = 'page:ordinary-inquiries';
const websiteInquiryPage = 'page:website-inquiries';

export function personalPageKey(item: MenuNavigationItem) {
  if (item.routeName === 'InquiryList') return ordinaryInquiryPage;
  if (item.routeName === 'WebsiteInquiryList') return websiteInquiryPage;
  return 'page:' + item.menuKey;
}

// Existing identity settings and live login snapshots can contain the former shared key.
export function expandInquirySettings(
  settings: AccessSettings,
): AccessSettings {
  const { 'page:inquiries': shared, ...individual } = settings;
  if (shared === undefined) return settings;
  return {
    [ordinaryInquiryPage]: shared,
    [websiteInquiryPage]: shared,
    ...individual,
  };
}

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
    for (const code of Object.keys(PERMISSION_DEFINITIONS)) {
      eligible.add(code);
    }
  } else if (scope === 'website' && roles.includes('BUSINESS_MANAGER')) {
    eligible.add('mail:thread:assign');
  }
  if (scope === 'website' && username === 'houyue')
    eligible.add('mail:message:delete');
  else if (!isFullAdministrator({ scope, roles, username }))
    eligible.delete('mail:message:delete');
  if (!isFullAdministrator({ scope, roles, username })) {
    if (
      scope !== 'website' ||
      !roles.some((role) => ['BUSINESS_MANAGER', 'COORDINATOR'].includes(role))
    ) {
      eligible.delete('website:customer:list');
      eligible.delete('website:customer:update');
      if (!permissions.includes('website:ai-review:submit'))
        eligible.delete('website:ai-review:submit');
    }
    eligible.delete('website:ai-review:manage');
    if (scope !== 'website' || !roles.includes('BUSINESS_MANAGER'))
      eligible.delete('website:ai-review:list');
  }
  for (const code of Object.keys(PERMISSION_DEFINITIONS))
    if (code.startsWith('website:knowledge:')) {
      if (
        scope === 'website' &&
        roles.some((r) =>
          ['BUSINESS_MANAGER', 'COORDINATOR', 'RESOURCE_MANAGER'].includes(r),
        )
      )
        eligible.add(code);
      else if (!permissions.includes(code)) eligible.delete(code);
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
  const personal = expandInquirySettings(settings);
  const menus = new Set<string>();
  const visiblePages = new Set<string>();
  const nodes = MENU_GROUPS.flatMap((group) => group.children).filter((item) =>
    item.scopes.includes(identity.scope),
  );
  for (const item of nodes) {
    const value = personal[personalPageKey(item)];
    const granted =
      value === true && item.permissions.some((code) => eligible.has(code));
    if (value === false || (!granted && !roleMenuKeys.includes(item.menuKey)))
      continue;
    menus.add(item.menuKey);
    visiblePages.add(item.routeName);
    if (!granted) continue;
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
  const access = { permissions: [...actions], menuKeys: [...menus] };
  const { groups, routes } = accessNavigation(
    { ...access, roles, scope: identity.scope },
    visiblePages,
  );
  return { ...access, navigation: groups, allowedRoutes: routes };
}

export function accessNavigation(
  actor: Pick<
    AuthenticatedUser,
    'permissions' | 'scope' | 'menuKeys' | 'roles'
  >,
  visiblePages?: ReadonlySet<string>,
) {
  const groups = MENU_GROUPS.map((group) => ({
    ...group,
    children: group.children.filter(
      (item) =>
        item.scopes.includes(actor.scope) &&
        (visiblePages
          ? visiblePages.has(item.routeName)
          : actor.menuKeys.includes(item.menuKey)) &&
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
