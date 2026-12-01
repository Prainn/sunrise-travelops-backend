import type { UserIdentityEntity } from '../users/user-identity.entity';
import { resolveIdentityAccess, type AccessSettings } from './identity-access';

describe('headquarters inquiry page settings', () => {
  const boss = {
    username: 'sunrise',
    scope: 'headquarters',
    roles: [{ code: 'BOSS', isEnabled: true }],
  } as UserIdentityEntity;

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
