import { effectivePermissions } from '../auth/identity-permissions';
import { LoginScope } from '../users/user-identity.entity';

export const MENU_ROLES = [
  'ROOT',
  'BOSS',
  'ADMIN',
  'BUSINESS_MANAGER',
  'COORDINATOR',
  'RESOURCE_MANAGER',
] as const;
export const MENU_DEFINITIONS = [
  {
    key: 'website-customers',
    title: 'customerList',
    group: 'customerManagement',
    permissions: ['website:customer:list'],
    scopes: ['headquarters', 'website'],
  },
  {
    key: 'oss-management',
    title: 'ossManagement',
    group: 'systemManagement',
    permissions: ['sys:oss:list'],
    scopes: ['headquarters'],
  },
  {
    key: 'notifications',
    title: 'notificationManagement',
    group: 'systemManagement',
    permissions: ['sys:notification:list'],
    scopes: ['headquarters'],
  },
  {
    key: 'notification-records',
    title: 'notificationRecords',
    group: 'systemManagement',
    permissions: ['sys:notification-record:list'],
    scopes: ['headquarters'],
  },
  {
    key: 'website-ai-review',
    title: 'websiteAiReview',
    group: 'websiteInquiries',
    permissions: ['website:ai-review:submit'],
    scopes: ['website', 'headquarters'],
  },
  {
    key: 'website-ai-reviews',
    title: 'websiteAiReviews',
    group: 'systemManagement',
    permissions: ['website:ai-review:list'],
    scopes: ['website', 'headquarters'],
  },
  {
    key: 'mail-inbox',
    title: 'mailInbox',
    group: 'websiteInquiries',
    permissions: ['mail:thread:list'],
    scopes: ['website', 'headquarters'],
  },
  {
    key: 'mail-integration',
    title: 'mailIntegration',
    group: 'websiteInquiries',
    permissions: ['whatsapp:integration:list'],
    scopes: ['headquarters'],
  },
  {
    key: 'whatsapp-inbox',
    title: 'whatsappInbox',
    group: 'whatsappWorkbench',
    permissions: ['whatsapp:conversation:list'],
    scopes: ['headquarters', 'website'],
  },
  {
    key: 'whatsapp-integration',
    title: 'whatsappIntegration',
    group: 'whatsappWorkbench',
    permissions: ['whatsapp:integration:list'],
    scopes: ['headquarters'],
  },
  {
    key: 'whatsapp-quick-replies',
    title: 'whatsappQuickReplies',
    group: 'whatsappWorkbench',
    permissions: ['whatsapp:quick-reply:list'],
    scopes: ['headquarters', 'website'],
  },
  {
    key: 'shengxu-agency-summary',
    title: 'shengxuAgencySummary',
    group: 'dataLedgers',
    permissions: ['ledger:summary:list'],
    scopes: ['headquarters', 'shengxu'],
  },
  {
    key: 'shengxu-coordinator-summary',
    title: 'shengxuCoordinatorSummary',
    group: 'dataLedgers',
    permissions: ['ledger:summary:list'],
    scopes: ['headquarters', 'shengxu'],
  },
  {
    key: 'linxi-quote-summary',
    title: 'linxiQuoteSummary',
    group: 'dataLedgers',
    permissions: ['ledger:summary:list'],
    scopes: ['headquarters', 'linxi'],
  },
  {
    key: 'linxi-platform-summary',
    title: 'linxiPlatformSummary',
    group: 'dataLedgers',
    permissions: ['ledger:summary:list'],
    scopes: ['headquarters', 'linxi'],
  },
  {
    key: 'website-quote-summary',
    title: 'websiteQuoteSummary',
    group: 'dataLedgers',
    permissions: ['ledger:summary:list'],
    scopes: ['headquarters', 'website'],
  },
  {
    key: 'website-platform-summary',
    title: 'websitePlatformSummary',
    group: 'dataLedgers',
    permissions: ['ledger:summary:list'],
    scopes: ['headquarters', 'website'],
  },

  {
    key: 'account-links',
    title: 'accountLinks',
    group: 'systemManagement',
    permissions: ['sys:account-link:list'],
    scopes: ['headquarters'],
  },
  {
    key: 'menu-permissions',
    title: 'menuPermissions',
    group: 'systemManagement',
    permissions: ['sys:menu-permission:list'],
    scopes: ['headquarters'],
  },
  {
    key: 'dict',
    title: 'systemDictionary',
    group: 'systemManagement',
    permissions: ['sys:dict:list'],
  },
  {
    key: 'business-dict',
    title: 'businessCategories',
    group: 'systemManagement',
    permissions: ['sys:business-dictionary:list'],
  },
  {
    key: 'business-groups',
    title: 'businessGroups',
    group: 'systemManagement',
    permissions: ['sys:business-group:list'],
    scopes: ['headquarters', 'linxi'],
  },
  {
    key: 'users',
    title: 'userList',
    group: 'systemManagement',
    permissions: ['sys:user:list'],
  },
  {
    key: 'operations',
    title: 'operationLogs',
    group: 'systemManagement',
    permissions: ['sys:operation-log:list'],
  },
  {
    key: 'inquiries',
    title: 'inquiryList',
    group: 'inquiries',
    permissions: ['inquiry:list', 'website:inquiry:list'],
  },
  {
    key: 'inquiry-summary',
    title: 'inquiryLogReport',
    group: 'inquiries',
    permissions: ['inquiry:list'],
    scopes: ['headquarters', 'shengxu'],
  },
  {
    key: 'website-trip-cards',
    title: 'tripCards',
    group: 'websiteInquiries',
    permissions: ['website:itinerary:list'],
    scopes: ['headquarters', 'website'],
  },
  {
    key: 'website-inquiry-summary',
    title: 'inquiryLogReport',
    group: 'websiteInquiries',
    permissions: ['website:inquiry:list'],
    scopes: ['headquarters', 'linxi', 'website'],
  },
  {
    key: 'website-config',
    title: 'websiteResources',
    group: 'tourismResources',
    permissions: ['website:config:list'],
    scopes: ['headquarters', 'website'],
  },
  {
    key: 'agency',
    title: 'travelAgencies',
    group: 'tourismResources',
    permissions: ['resource:agency:list'],
    scopes: ['headquarters', 'shengxu'],
  },
  {
    key: 'city',
    title: 'cities',
    group: 'tourismResources',
    permissions: ['resource:city:list'],
  },
  {
    key: 'hotel',
    title: 'hotels',
    group: 'tourismResources',
    permissions: ['resource:hotel:list'],
  },
  {
    key: 'restaurant',
    title: 'restaurants',
    group: 'tourismResources',
    permissions: ['resource:restaurant:list'],
  },
  {
    key: 'attraction',
    title: 'attractions',
    group: 'tourismResources',
    permissions: ['resource:attraction:list'],
  },
  {
    key: 'transport',
    title: 'vehicleModels',
    group: 'tourismResources',
    permissions: ['resource:transport:list'],
  },
  {
    key: 'flight',
    title: 'flights',
    group: 'tourismResources',
    permissions: ['resource:flight:list'],
  },
  {
    key: 'guide-people',
    title: 'guideList',
    group: 'guideManagement',
    permissions: ['resource:guide:list'],
  },
  {
    key: 'guide-leaves',
    title: 'guideLeaves',
    group: 'guideManagement',
    permissions: ['resource:guide:list'],
  },
  {
    key: 'guide-ratings',
    title: 'guideRatings',
    group: 'guideManagement',
    permissions: ['tour:rating:list'],
  },
  {
    key: 'tours',
    title: 'tours',
    group: 'dataLedgers',
    permissions: ['tour:list'],
  },
  {
    key: 'shengxu-ledger',
    title: 'shengxuLedger',
    group: 'dataLedgers',
    permissions: ['ledger:shengxu:list'],
    scopes: ['headquarters', 'shengxu'],
  },
  {
    key: 'website-visits',
    title: 'websiteVisits',
    group: 'dataLedgers',
    permissions: ['website:visit:list'],
    scopes: ['headquarters', 'website'],
  },
  {
    key: 'direct-ledger',
    title: 'directLedger',
    group: 'dataLedgers',
    permissions: ['ledger:direct:list'],
    scopes: ['headquarters', 'linxi'],
  },
  {
    key: 'website-ledger',
    title: 'websiteLedger',
    group: 'dataLedgers',
    permissions: ['ledger:direct:list'],
    scopes: ['headquarters', 'website'],
  },
] as const;

export interface MenuNavigationItem {
  key: string;
  menuKey: string;
  title: string;
  routeName: string;
  scopes: LoginScope[];
  permissions: string[];
}

export interface MenuNavigationGroup {
  key: string;
  title: string;
  routeName: string;
  children: MenuNavigationItem[];
}

type MenuKey = (typeof MENU_DEFINITIONS)[number]['key'];
const ALL_SCOPES: LoginScope[] = [
  'headquarters',
  'shengxu',
  'linxi',
  'website',
];

function menuItem(
  menuKey: MenuKey,
  routeName: string,
  access?: Pick<MenuNavigationItem, 'scopes' | 'permissions'>,
): MenuNavigationItem {
  const definition = MENU_DEFINITIONS.find((menu) => menu.key === menuKey)!;
  return {
    key: routeName,
    menuKey,
    title: definition.title,
    routeName,
    scopes:
      access?.scopes ??
      ('scopes' in definition ? [...definition.scopes] : [...ALL_SCOPES]),
    permissions: access?.permissions ?? [...definition.permissions],
  };
}

/** Shared display order; node identity is distinct from the persisted grant key. */
export const MENU_GROUPS: MenuNavigationGroup[] = [
  {
    key: 'system',
    title: 'systemManagement',
    routeName: 'System',
    children: [
      menuItem('menu-permissions', 'MenuPermissions'),
      menuItem('notifications', 'NotificationManagement'),
      menuItem('notification-records', 'NotificationRecords'),
      menuItem('website-ai-reviews', 'SystemAiReviews'),
      menuItem('oss-management', 'OssManagement'),
      menuItem('dict', 'Dict'),
      menuItem('business-dict', 'BusinessCategory'),
      menuItem('users', 'User'),
      menuItem('business-groups', 'BusinessGroups'),
      menuItem('account-links', 'AccountLinks'),
      menuItem('operations', 'OperationLogs'),
    ],
  },
  {
    key: 'whatsapp-workbench',
    title: 'whatsappWorkbench',
    routeName: 'WhatsappWorkbench',
    children: [
      menuItem('whatsapp-inbox', 'WhatsappInbox'),
      menuItem('whatsapp-quick-replies', 'WhatsappQuickReplies'),
      menuItem('whatsapp-integration', 'WhatsappIntegration'),
    ],
  },
  {
    key: 'inquiries',
    title: 'inquiries',
    routeName: 'Inquiries',
    children: [
      menuItem('inquiries', 'InquiryList', {
        scopes: ['headquarters', 'shengxu'],
        permissions: ['inquiry:list'],
      }),
      menuItem('inquiry-summary', 'InquiryLogReport'),
    ],
  },
  {
    key: 'website-inquiries',
    title: 'websiteInquiries',
    routeName: 'WebsiteInquiries',
    children: [
      menuItem('mail-inbox', 'MailInbox'),
      menuItem('mail-integration', 'MailIntegration'),
      menuItem('inquiries', 'WebsiteInquiryList', {
        scopes: ['headquarters', 'linxi', 'website'],
        permissions: ['website:inquiry:list'],
      }),
      menuItem('website-inquiry-summary', 'WebsiteInquiryLogReport'),
      menuItem('website-trip-cards', 'WebsiteTripCards'),
      menuItem('website-ai-review', 'WebsiteAiReview'),
    ],
  },
  {
    key: 'resources',
    title: 'tourismResources',
    routeName: 'TourismResources',
    children: [
      menuItem('website-config', 'WebsiteResources'),
      menuItem('agency', 'Agency'),
      menuItem('city', 'CityResource'),
      menuItem('hotel', 'Hotel'),
      menuItem('restaurant', 'Restaurant'),
      menuItem('attraction', 'Attraction'),
      menuItem('transport', 'TransportResource'),
      menuItem('flight', 'FlightResource'),
    ],
  },
  {
    key: 'guides',
    title: 'guideManagement',
    routeName: 'GuideManagement',
    children: [
      menuItem('guide-people', 'Guide'),
      menuItem('guide-leaves', 'GuideLeaves'),
      menuItem('guide-ratings', 'GuideRatings'),
    ],
  },
  {
    key: 'data-ledgers',
    title: 'dataLedgers',
    routeName: 'DataLedgers',
    children: [
      menuItem('tours', 'TourList'),
      menuItem('shengxu-ledger', 'ShengxuLedger'),
      menuItem('direct-ledger', 'DirectLedger'),
      menuItem('website-ledger', 'WebsiteLedger'),
      menuItem('shengxu-agency-summary', 'ShengxuAgencySummary'),
      menuItem('shengxu-coordinator-summary', 'ShengxuCoordinatorSummary'),
      menuItem('linxi-quote-summary', 'LinxiQuoteSummary'),
      menuItem('linxi-platform-summary', 'LinxiPlatformSummary'),
      menuItem('website-quote-summary', 'WebsiteQuoteSummary'),
      menuItem('website-platform-summary', 'WebsitePlatformSummary'),
      menuItem('website-visits', 'WebsiteVisits'),
    ],
  },
  {
    key: 'customer-management',
    title: 'customerManagement',
    routeName: 'CustomerManagement',
    children: [menuItem('website-customers', 'WebsiteCustomerList')],
  },
];

export function allowedMenuKeys(scope: LoginScope, roles: string[]): string[] {
  // Role-menu configuration is the upper bound across duties; navigation uses live actor permissions.
  const permissions = effectivePermissions(scope, roles, 'both');
  return MENU_DEFINITIONS.filter(
    (menu) =>
      (!('scopes' in menu) ||
        (menu.scopes as readonly string[]).includes(scope)) &&
      menu.permissions.some((permission) => permissions.includes(permission)),
  ).map((menu) => menu.key);
}

export function roleMenuKeys(role: string): string[] {
  const scopes: LoginScope[] = ['ROOT', 'BOSS', 'ADMIN', 'EXECUTIVE'].includes(
    role,
  )
    ? ['headquarters']
    : ['shengxu', 'linxi', 'website'];
  return [
    ...new Set(scopes.flatMap((scope) => allowedMenuKeys(scope, [role]))),
  ];
}

export function validMenuSnapshot(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MENU_DEFINITIONS.length &&
    value.every(
      (key) =>
        typeof key === 'string' &&
        MENU_DEFINITIONS.some((menu) => menu.key === key),
    ) &&
    new Set(value).size === value.length
  );
}
