import fc from 'fast-check';
import {
  expandInquirySettings,
  identityDefaults,
  MANAGE_IDENTITY_ACCESS,
  resolveIdentityAccess,
} from './identity-access';
import { MENU_GROUPS } from './menu-definitions';
import { PERMISSION_DEFINITIONS } from '../auth/permissions';
import { isFullAdministrator } from '../auth/account-access';
import type {
  LoginScope,
  UserIdentityEntity,
} from '../users/user-identity.entity';
import type { CoordinatorDuty } from '../users/coordinator-assignment';

const ALL_SCOPES: LoginScope[] = [
  'headquarters',
  'shengxu',
  'linxi',
  'website',
];
const ALL_ROLES = [
  'ROOT',
  'BOSS',
  'ADMIN',
  'EXECUTIVE',
  'BUSINESS_MANAGER',
  'COORDINATOR',
  'RESOURCE_MANAGER',
] as const;
const ALL_PERMS = Object.keys(PERMISSION_DEFINITIONS);
const ALL_MENU_KEYS = [
  ...new Set(
    MENU_GROUPS.flatMap((g) => g.children.map((item) => item.menuKey)),
  ),
];
const ALL_PAGE_KEYS = [
  'page:inquiries',
  'page:ordinary-inquiries',
  'page:website-inquiries',
  ...ALL_MENU_KEYS.map((k) => `page:${k}`),
];

const adversarialSettingsArb = fc
  .array(
    fc.tuple(
      fc.constantFrom(...ALL_PERMS, ...ALL_PAGE_KEYS, 'unknown:fake:write'),
      fc.boolean(),
    ),
    { minLength: 0, maxLength: 20 },
  )
  .map((entries) => Object.fromEntries(entries));

const identityArb = fc
  .record({
    scope: fc.constantFrom<LoginScope>(...ALL_SCOPES),
    roles: fc.subarray([...ALL_ROLES], { minLength: 1, maxLength: 3 }),
    coordinatorDuty: fc.constantFrom<CoordinatorDuty | null>(
      'reception',
      'operation',
      'both',
      null,
    ),
    username: fc.constantFrom('mango', 'sunrise', 'houyue', 'alice', 'bob'),
  })
  .map(
    (r) =>
      ({
        id: 'id-1',
        scope: r.scope,
        username: r.username,
        coordinatorDuty: r.coordinatorDuty,
        roles: r.roles.map((code) => ({ code, isEnabled: true })),
      }) as unknown as UserIdentityEntity,
  );

describe('PBT: RBAC and personal identity access security ceilings', () => {
  it('enforces privilege ceilings under arbitrary adversarial AccessSettings', () => {
    fc.assert(
      fc.property(
        identityArb,
        fc.subarray(ALL_MENU_KEYS),
        adversarialSettingsArb,
        (identity, roleMenuKeys, settings) => {
          const roles = identity.roles.map((r) => r.code);
          const fullAdmin = isFullAdministrator({
            scope: identity.scope,
            roles,
            username: identity.username,
          });
          const resolved = resolveIdentityAccess(
            identity,
            roleMenuKeys,
            settings,
          );
          const perms = new Set(resolved.permissions);

          // 1. Personal access management belongs exclusively to full admin (headquarters mango ROOT).
          expect(perms.has(MANAGE_IDENTITY_ACCESS)).toBe(fullAdmin);

          // 2. mail:message:delete belongs only to fullAdmin or website/houyue.
          if (
            !fullAdmin &&
            !(identity.scope === 'website' && identity.username === 'houyue')
          ) {
            expect(perms.has('mail:message:delete')).toBe(false);
          }

          // 3. website:ai-review:manage belongs only to fullAdmin.
          if (!fullAdmin) {
            expect(perms.has('website:ai-review:manage')).toBe(false);
          }

          // 4. website scope must NEVER receive ordinary inquiry/itinerary or agency permissions.
          if (identity.scope === 'website') {
            for (const p of perms) {
              expect(p.startsWith('inquiry:')).toBe(false);
              expect(p.startsWith('itinerary:')).toBe(false);
              expect(p.startsWith('resource:agency:')).toBe(false);
            }
          }

          // A personal grant is required for otherwise closed communication actions.
          if (
            identity.scope === 'headquarters' &&
            roles.includes('BOSS') &&
            !fullAdmin
          ) {
            const defaults = identityDefaults(identity).permissions;
            for (const code of perms) {
              if (
                /^(whatsapp|mail):/.test(code) &&
                !code.endsWith(':list') &&
                !defaults.includes(code)
              ) {
                expect(settings[code]).toBe(true);
              }
            }
          }

          // Visible menu items match scope and at least one granted permission.
          for (const group of resolved.navigation) {
            for (const item of group.children) {
              expect(item.scopes).toContain(identity.scope);
              expect(item.permissions.some((code) => perms.has(code))).toBe(
                true,
              );
            }
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it('ensures page:* personal grants only ever add read (:list) permissions, never writes', () => {
    const pageOnlySettingsArb = fc
      .array(fc.tuple(fc.constantFrom(...ALL_PAGE_KEYS), fc.boolean()), {
        minLength: 1,
        maxLength: 12,
      })
      .map((entries) => Object.fromEntries(entries));

    fc.assert(
      fc.property(
        identityArb,
        fc.subarray(ALL_MENU_KEYS),
        pageOnlySettingsArb,
        (identity, roleMenuKeys, pageSettings) => {
          const base = new Set(identityDefaults(identity).permissions);
          const resolved = resolveIdentityAccess(
            identity,
            roleMenuKeys,
            pageSettings,
          );
          for (const code of resolved.permissions) {
            if (!base.has(code) && code !== MANAGE_IDENTITY_ACCESS) {
              expect(code.endsWith(':list')).toBe(true);
            }
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('keeps expandInquirySettings idempotent and semantically faithful', () => {
    fc.assert(
      fc.property(adversarialSettingsArb, (settings) => {
        const once = expandInquirySettings(settings);
        const twice = expandInquirySettings(once);
        expect(twice).toEqual(once);
        expect('page:inquiries' in once).toBe(false);
      }),
      { numRuns: 150 },
    );
  });
});
