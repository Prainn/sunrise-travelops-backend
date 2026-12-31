import type { UserIdentityEntity } from '../users/user-identity.entity';
import {
  identityDefaults,
  resolveIdentityAccess,
  type AccessSettings,
} from './identity-access';

describe('headquarters inquiry page settings', () => {
  const boss = {
    username: 'sunrise',
    scope: 'headquarters',
    roles: [{ code: 'BOSS', isEnabled: true }],
  } as UserIdentityEntity;

  it.each(['sunrise', 'murphy'])(
    'grants %s assistant and personal AI tools without administration',
    (username) => {
      const identity = { ...boss, username };
      const { permissions, eligible } = identityDefaults(identity);
      const knowledge = (code: string) => code.startsWith('website:knowledge:');
      const expected = ['website:knowledge:list', 'website:knowledge:use'];
      expect(permissions.filter(knowledge).sort()).toEqual(expected);
      expect([...eligible].filter(knowledge).sort()).toEqual(expected);
      const access = resolveIdentityAccess(identity, [], {
        'website:knowledge:use': false,
        'website:knowledge:edit': true,
        'website:knowledge:review': true,
      });
      expect(access.permissions.filter(knowledge)).toEqual([
        'website:knowledge:list',
      ]);
      const ordinary = identityDefaults({ ...identity, username: 'other' });
      expect(
        permissions.filter((p) => p.startsWith('website:ai-review:')),
      ).toEqual(['website:ai-review:submit']);
      expect(
        [...eligible].filter((p) => p.startsWith('website:ai-review:')),
      ).toEqual(['website:ai-review:submit']);
      const tools = resolveIdentityAccess(identity, [], {
        'page:website-ai-review': true,
        'page:notification-records': true,
        'page:website-ai-reviews': true,
        'website:ai-review:manage': true,
      });
      expect(tools.allowedRoutes.sort()).toEqual([
        'Dashboard',
        'NotificationRecords',
        'Profile',
        'WebsiteAiReview',
      ]);
      expect(tools.permissions).not.toContain('website:ai-review:manage');
      expect(
        permissions.filter(
          (p) => !knowledge(p) && p !== 'website:ai-review:submit',
        ),
      ).toEqual(ordinary.permissions);
      expect([...ordinary.eligible].filter(knowledge)).toEqual([]);
    },
  );

  it.each<
    [{ settings: AccessSettings; roleMenus: string[] }, boolean, boolean]
  >([
    [{ settings: {}, roleMenus: ['inquiries'] }, true, true],
    [
      {
        settings: { 'page:ordinary-inquiries': false },
        roleMenus: ['inquiries'],
      },
      false,
      true,
    ],
    [
      {
        settings: { 'page:website-inquiries': false },
        roleMenus: ['inquiries'],
      },
      true,
      false,
    ],
    [
      { settings: { 'page:website-inquiries': true }, roleMenus: [] },
      false,
      true,
    ],
    [
      { settings: { 'page:ordinary-inquiries': true }, roleMenus: [] },
      true,
      false,
    ],
    [
      { settings: { 'page:inquiries': false }, roleMenus: ['inquiries'] },
      false,
      false,
    ],
    [{ settings: { 'page:inquiries': true }, roleMenus: [] }, true, true],
    [
      {
        settings: {
          'page:website-inquiries': true,
          'website:inquiry:list': false,
        },
        roleMenus: [],
      },
      false,
      false,
    ],
  ])(
    'resolves %j without coupling list or detail routes',
    ({ settings, roleMenus }, ordinary, website) => {
      const { allowedRoutes, navigation } = resolveIdentityAccess(
        boss,
        roleMenus,
        settings,
      );
      const displayed = navigation.flatMap((group) =>
        group.children.map((item) => item.routeName),
      );
      for (const [list, logs, visible] of [
        ['InquiryList', 'InquiryLogs', ordinary],
        ['WebsiteInquiryList', 'WebsiteInquiryLogs', website],
      ] as const) {
        expect(displayed.includes(list)).toBe(visible);
        expect(allowedRoutes.includes(list)).toBe(visible);
        expect(allowedRoutes.includes(logs)).toBe(visible);
      }
    },
  );
});
