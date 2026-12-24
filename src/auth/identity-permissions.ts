import {
  isFullAdministrator,
  isHeadquartersBoss,
  BOSS_DENIED_PERMISSIONS,
} from './account-access';
import {
  PERMISSION_DEFINITIONS,
  ADMIN_PERMISSIONS,
  BUSINESS_GROUP_PERMISSIONS,
  LEDGER_PERMISSIONS,
  INQUIRY_PERMISSIONS,
  RESOURCE_PERMISSIONS,
  TOUR_PERMISSIONS,
  WEBSITE_PERMISSIONS,
  WHATSAPP_PERMISSIONS,
  MAIL_PERMISSIONS,
} from './permissions';
import type { CoordinatorDuty } from '../users/coordinator-assignment';
import { LoginScope } from '../users/user-identity.entity';
const knowledge = [
  'website:knowledge:list',
  'website:knowledge:edit',
  'website:knowledge:import',
  'website:knowledge:review',
  'website:knowledge:publish',
  'website:knowledge:disable',
  'website:knowledge:download',
  'website:knowledge:use',
];
const userPermissions = ADMIN_PERMISSIONS.filter((p) =>
  p.startsWith('sys:user:'),
);
const reads = [
  ...ADMIN_PERMISSIONS.filter(
    (p) => p.endsWith(':list') && p !== 'sys:operation-log:list',
  ),
  'itinerary:download',
  'tour:list',
  'tour:rating:list',
];
export const ROLE_PERMISSIONS: Record<string, readonly string[]> = {
  ROOT: [
    'sys:oss:list',
    'sys:oss:create',
    'sys:oss:update',
    'sys:oss:delete',
    'sys:notification:list',
    'sys:notification-record:list',
    'sys:notification:update',
    'sys:account-link:manage',
    'sys:menu-permission:list',
    'sys:menu-permission:update',
    ...ADMIN_PERMISSIONS,
    'inquiry:transfer',
    'itinerary:download',
    ...TOUR_PERMISSIONS,
  ],
  EXECUTIVE: reads,
  ADMIN: [
    'sys:oss:list',
    'sys:oss:create',
    'sys:oss:update',
    'sys:oss:delete',
    'sys:notification:list',
    'sys:notification-record:list',
    'sys:notification:update',
    'sys:account-link:manage',
    ...ADMIN_PERMISSIONS.filter(
      (p) => !p.startsWith('inquiry:') && !p.startsWith('itinerary:'),
    ),
    'inquiry:list',
    'itinerary:list',
    'itinerary:download',
    'tour:list',
    'tour:rating:list',
  ],
  BUSINESS_MANAGER: [
    'sys:business-dictionary:list',
    ...INQUIRY_PERMISSIONS,
    ...RESOURCE_PERMISSIONS,
    ...userPermissions,
    'inquiry:archive',
    'inquiry:transfer',
    'itinerary:download',
    ...TOUR_PERMISSIONS,
  ],
  COORDINATOR: [
    'sys:business-dictionary:list',
    ...INQUIRY_PERMISSIONS,
    'itinerary:download',
    'tour:list',
    'tour:create',
    'tour:update',
    'tour:rating:list',
    'tour:rating:update',
  ],
  RESOURCE_MANAGER: ['sys:business-dictionary:list', ...RESOURCE_PERMISSIONS],
};

const websiteReads = [
  'website:inquiry:list',
  'website:itinerary:list',
  'website:itinerary:download',
  'website:config:list',
];
const websiteCoordinatorPermissions = [
  ...websiteReads,
  'website:inquiry:create',
  'website:inquiry:update',
  'website:inquiry:delete',
  'website:itinerary:create',
  'website:itinerary:update',
  'website:itinerary:confirm',
];
const WEBSITE_ROLE_PERMISSIONS: Record<string, readonly string[]> = {
  ROOT: WEBSITE_PERMISSIONS,
  ADMIN: [...websiteReads, 'website:config:update'],
  EXECUTIVE: websiteReads,
  BUSINESS_MANAGER: [
    ...websiteCoordinatorPermissions,
    'website:inquiry:transfer',
    'website:inquiry:archive',
  ],
  COORDINATOR: websiteCoordinatorPermissions,
  RESOURCE_MANAGER: ['website:config:list', 'website:config:update'],
};

export function effectivePermissions(
  scope: LoginScope,
  roles: string[],
  duty: CoordinatorDuty | null = null,
): string[] {
  const permissions = rolePermissions(scope, roles, duty);
  const reads = [
    ['sys:account-link:manage', 'sys:account-link:list'],
    ['whatsapp:integration:manage', 'whatsapp:integration:list'],
    ['whatsapp:quick-reply:manage', 'whatsapp:quick-reply:list'],
    ['website:visit:list', 'website:visit:confirm'],
  ];
  return [
    ...new Set([
      ...permissions,
      ...reads
        .filter(([action]) => permissions.includes(action))
        .map(([, read]) => read),
    ]),
  ].sort();
}

function rolePermissions(
  scope: LoginScope,
  roles: string[],
  coordinatorDuty: CoordinatorDuty | null = null,
): string[] {
  if (isHeadquartersBoss({ scope, roles }))
    return rolePermissions(scope, ['ROOT'], coordinatorDuty).filter(
      (p) =>
        !p.startsWith('whatsapp:') &&
        !p.startsWith('mail:') &&
        !BOSS_DENIED_PERMISSIONS.includes(p),
    );
  const summaryPermissions = (
    scope === 'headquarters'
      ? roles.some((role) => ['ROOT', 'ADMIN', 'EXECUTIVE'].includes(role))
      : roles.some((role) =>
          ['BUSINESS_MANAGER', 'COORDINATOR', 'RESOURCE_MANAGER'].includes(
            role,
          ),
        )
  )
    ? ['ledger:summary:list']
    : [];
  const visitPermissions =
    (scope === 'website' &&
      roles.some((role) =>
        ['BUSINESS_MANAGER', 'COORDINATOR'].includes(role),
      )) ||
    (scope === 'headquarters' &&
      roles.some((role) => ['ROOT', 'ADMIN', 'EXECUTIVE'].includes(role)))
      ? ['website:visit:list', 'website:visit:export']
      : [];
  const ledgerPermissions =
    scope === 'headquarters'
      ? roles.some((role) => ['ROOT', 'ADMIN', 'EXECUTIVE'].includes(role))
        ? LEDGER_PERMISSIONS.filter(
            (p) =>
              p.endsWith(':list') ||
              (roles.includes('ROOT') && p.endsWith(':create')),
          )
        : []
      : roles.some((role) => ['BUSINESS_MANAGER', 'COORDINATOR'].includes(role))
        ? LEDGER_PERMISSIONS.filter(
            (p) =>
              p.startsWith(
                scope === 'shengxu' ? 'ledger:shengxu:' : 'ledger:direct:',
              ) &&
              (!p.endsWith(':review') || roles.includes('BUSINESS_MANAGER')),
          )
        : [];
  const allowedRoles =
    scope === 'headquarters'
      ? ['ROOT', 'ADMIN', 'EXECUTIVE']
      : ['BUSINESS_MANAGER', 'COORDINATOR', 'RESOURCE_MANAGER'];
  const selected = roles.filter((role) => allowedRoles.includes(role));
  if (scope === 'headquarters' && selected.includes('ROOT'))
    return [
      ...ROLE_PERMISSIONS.ROOT,
      ...knowledge,
      'website:customer:list',
      'website:customer:update',
      'website:ai-review:submit',
      'website:ai-review:list',
      'website:ai-review:manage',
      ...WHATSAPP_PERMISSIONS,
      ...MAIL_PERMISSIONS,
      ...WEBSITE_ROLE_PERMISSIONS.ROOT,
      ...summaryPermissions,
      ...ledgerPermissions,
      ...visitPermissions,
    ];
  if (scope === 'headquarters' && selected.includes('EXECUTIVE'))
    return [
      ...reads,
      ...websiteReads,
      ...summaryPermissions,
      ...ledgerPermissions,
      ...visitPermissions,
    ];
  return [
    ...(scope === 'website'
      ? selected.includes('BUSINESS_MANAGER')
        ? knowledge
        : [
            ...(selected.includes('COORDINATOR')
              ? [
                  'website:knowledge:list',
                  'website:knowledge:edit',
                  'website:knowledge:use',
                ]
              : []),
            ...(selected.includes('RESOURCE_MANAGER')
              ? [
                  'website:knowledge:list',
                  'website:knowledge:edit',
                  'website:knowledge:import',
                ]
              : []),
          ]
      : []),
    ...(scope === 'website' &&
    selected.some((role) => ['BUSINESS_MANAGER', 'COORDINATOR'].includes(role))
      ? [
          'website:customer:list',
          'website:customer:update',
          'website:ai-review:submit',
        ]
      : []),
    ...(scope === 'website' && selected.includes('BUSINESS_MANAGER')
      ? ['website:ai-review:list']
      : []),
    ...(scope === 'website' &&
    selected.some((role) => ['BUSINESS_MANAGER', 'COORDINATOR'].includes(role))
      ? MAIL_PERMISSIONS.filter((p) => p !== 'mail:thread:assign')
      : []),
    ...(scope === 'website'
      ? selected.includes('BUSINESS_MANAGER')
        ? WHATSAPP_PERMISSIONS.filter(
            (p) => p !== 'whatsapp:integration:manage',
          )
        : selected.includes('COORDINATOR')
          ? WHATSAPP_PERMISSIONS.filter(
              (p) =>
                ![
                  'whatsapp:conversation:assign',
                  'whatsapp:integration:manage',
                  'whatsapp:quick-reply:manage',
                ].includes(p),
            )
          : []
      : []),
    ...summaryPermissions,
    ...ledgerPermissions,
    ...visitPermissions,
    ...(scope === 'linxi' && selected.includes('BUSINESS_MANAGER')
      ? BUSINESS_GROUP_PERMISSIONS
      : []),
    ...new Set(
      selected.flatMap((role) => [
        ...(ROLE_PERMISSIONS[role] ?? []),
        ...(scope === 'website' || scope === 'linxi' || scope === 'headquarters'
          ? (WEBSITE_ROLE_PERMISSIONS[role] ?? [])
          : []),
      ]),
    ),
  ]
    .filter((permission) => {
      if (
        ['inquiry:delete', 'website:inquiry:delete'].includes(permission) &&
        scope !== 'headquarters' &&
        scope !== 'shengxu' &&
        !selected.includes('BUSINESS_MANAGER') &&
        coordinatorDuty === 'operation'
      )
        return false;
      if (
        ['linxi', 'website'].includes(scope) &&
        permission.startsWith('resource:agency:')
      )
        return false;
      if (
        scope === 'website' &&
        (permission.startsWith('inquiry:') ||
          permission.startsWith('itinerary:'))
      )
        return false;
      return true;
    })
    .sort();
}

/** Account restrictions are recomputed for every authenticated request. */
export function effectiveAccountPermissions(
  scope: LoginScope,
  roles: string[],
  coordinatorDuty: CoordinatorDuty | null,
  username: string,
): string[] {
  if (isFullAdministrator({ scope, roles, username }))
    return Object.keys(PERMISSION_DEFINITIONS).sort();
  return effectivePermissions(scope, roles, coordinatorDuty).filter(
    (p) =>
      (!p.startsWith('website:knowledge:') || scope === 'website') &&
      (!p.startsWith('website:customer:') || scope === 'website') &&
      (!p.startsWith('website:ai-review:') ||
        (scope === 'website' &&
          ((p === 'website:ai-review:submit' &&
            roles.some((role) =>
              ['COORDINATOR', 'BUSINESS_MANAGER'].includes(role),
            )) ||
            (roles.includes('BUSINESS_MANAGER') && p.endsWith(':list'))))) &&
      ((!p.startsWith('whatsapp:') && !p.startsWith('mail:')) ||
        scope === 'website'),
  );
}
