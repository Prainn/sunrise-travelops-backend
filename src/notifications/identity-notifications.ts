import { effectiveAccountPermissions } from '../auth/identity-permissions';
import type { LoginScope } from '../users/user-identity.entity';
import {
  NOTIFICATION_TYPES,
  type NotificationType,
} from './notification-settings';

interface NotificationIdentity {
  roles: string[];
  username: string;
  settings?: Record<string, boolean> | null;
}

interface RecipientRule {
  scope: LoginScope | 'business';
  read: string;
  role?: string;
  action?: string;
  managerOnly?: boolean;
}

const rules: Record<NotificationType, RecipientRule> = {
  mail_unassigned: {
    scope: 'website',
    read: 'mail:thread:list',
    managerOnly: true,
  },
  mail_no_reply: { scope: 'website', read: 'mail:thread:list' },
  mail_reply: { scope: 'website', read: 'mail:thread:list' },
  mail_assignment: {
    scope: 'website',
    read: 'mail:thread:list',
    role: 'COORDINATOR',
  },
  whatsapp_unassigned: {
    scope: 'website',
    read: 'whatsapp:conversation:list',
    action: 'whatsapp:conversation:assign',
    managerOnly: true,
  },
  whatsapp_no_reply: { scope: 'website', read: 'whatsapp:conversation:list' },
  whatsapp_message: {
    scope: 'website',
    read: 'whatsapp:conversation:list',
    action: 'whatsapp:message:send',
    role: 'COORDINATOR',
  },
  whatsapp_assignment: {
    scope: 'website',
    read: 'whatsapp:conversation:list',
    action: 'whatsapp:message:send',
    role: 'COORDINATOR',
  },
  linxi_ledger_review: {
    scope: 'linxi',
    read: 'ledger:direct:list',
    action: 'ledger:direct:review',
    managerOnly: true,
  },
  website_ledger_review: {
    scope: 'website',
    read: 'ledger:direct:list',
    action: 'ledger:direct:review',
    managerOnly: true,
  },
  linxi_ledger_operate: {
    scope: 'linxi',
    read: 'ledger:direct:list',
    action: 'ledger:direct:operate',
  },
  website_ledger_operate: {
    scope: 'website',
    read: 'ledger:direct:list',
    action: 'ledger:direct:operate',
  },
  trip_card: {
    scope: 'website',
    read: 'website:itinerary:list',
    role: 'COORDINATOR',
  },
  inquiry_follow_up: {
    scope: 'business',
    read: 'inquiry:list',
    role: 'COORDINATOR',
  },
};

export function usesConversationOwner(type: NotificationType) {
  return (
    type === 'mail_reply' ||
    type === 'mail_no_reply' ||
    type === 'whatsapp_no_reply'
  );
}

// Subscription overrides may change who is alerted, within the existing record visibility boundary.
export function notificationAccess(
  type: NotificationType,
  scope: LoginScope,
  identity: NotificationIdentity,
) {
  const rule = rules[type];
  const key = 'notification:' + type;
  const applicable =
    rule.scope === 'business' ? scope !== 'headquarters' : rule.scope === scope;
  const permissions = effectiveAccountPermissions(
    scope,
    identity.roles,
    null,
    identity.username,
  );
  const readPermission =
    type === 'inquiry_follow_up' && scope === 'website'
      ? 'website:inquiry:list'
      : rule.read;
  const readable = permissions.includes(readPermission);
  const canSeeRecords =
    applicable &&
    readable &&
    (!usesConversationOwner(type) ||
      identity.roles.some((role) =>
        ['COORDINATOR', 'BUSINESS_MANAGER'].includes(role),
      )) &&
    (!rule.managerOnly || identity.roles.includes('BUSINESS_MANAGER'));
  const inherited =
    canSeeRecords &&
    (!rule.role || identity.roles.includes(rule.role)) &&
    (!rule.action || permissions.includes(rule.action));
  const settings = identity.settings;
  const roleWithOverrides =
    inherited &&
    (!type.startsWith('whatsapp_') ||
      !rule.action ||
      settings?.[rule.action] !== false);
  const effective =
    canSeeRecords &&
    settings?.[readPermission] !== false &&
    (settings?.[key] ?? roleWithOverrides);
  return {
    key,
    label: NOTIFICATION_TYPES[type],
    applicable,
    inherited,
    effective,
  };
}

export function identityNotificationItems(
  scope: LoginScope,
  identity: NotificationIdentity,
) {
  return (Object.keys(NOTIFICATION_TYPES) as NotificationType[])
    .map((type) => notificationAccess(type, scope, identity))
    .filter((item) => item.applicable)
    .map(({ key, label, inherited, effective }) => ({
      key,
      label,
      inherited,
      effective,
    }));
}
