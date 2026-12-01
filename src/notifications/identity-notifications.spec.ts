import {
  identityNotificationItems,
  notificationAccess,
} from './identity-notifications';
import {
  NOTIFICATION_TYPES,
  type NotificationType,
} from './notification-settings';
import { eligibleWebsiteNotificationRecipient } from './website-notification-recipients';

const roles = ['BUSINESS_MANAGER', 'COORDINATOR'];
const identity = { username: 'manager', roles };
const types = Object.keys(NOTIFICATION_TYPES) as NotificationType[];

describe('personal notification permissions', () => {
  it.each(types)(
    '%s inherits, accepts a personal setting, and preserves other types',
    (type) => {
      const scope = type.startsWith('linxi_') ? 'linxi' : 'website';
      const before = notificationAccess(type, scope, identity);
      expect(before).toMatchObject({
        applicable: true,
        inherited: true,
        effective: true,
      });
      const denied = { ...identity, settings: { [before.key]: false } };
      const items = identityNotificationItems(scope, denied);
      expect(items.find((item) => item.key === before.key)?.effective).toBe(
        false,
      );
      expect(items.filter((item) => item.key !== before.key)).toEqual(
        identityNotificationItems(scope, identity).filter(
          (item) => item.key !== before.key,
        ),
      );
      expect(
        notificationAccess(type, scope, {
          ...identity,
          settings: { [before.key]: true },
        }).effective,
      ).toBe(true);
    },
  );
  it('allows a non-default recipient only for their own assigned mail with read access', () => {
    const manager = {
      id: 'self',
      openId: 'bound',
      username: 'manager',
      roles: ['BUSINESS_MANAGER'],
    };
    const subscribed = {
      ...manager,
      settings: { 'notification:mail_assignment': true },
    };
    expect(
      eligibleWebsiteNotificationRecipient(manager, 'self', 'mail_assignment'),
    ).toBe(false);
    expect(
      eligibleWebsiteNotificationRecipient(
        subscribed,
        'self',
        'mail_assignment',
      ),
    ).toBe(true);
    expect(
      eligibleWebsiteNotificationRecipient(
        subscribed,
        'other',
        'mail_assignment',
      ),
    ).toBe(false);
    expect(
      eligibleWebsiteNotificationRecipient(
        {
          ...subscribed,
          settings: { ...subscribed.settings, 'mail:thread:list': false },
        },
        'self',
        'mail_assignment',
      ),
    ).toBe(false);
    expect(
      notificationAccess('mail_assignment', 'linxi', subscribed).effective,
    ).toBe(false);
  });
});
