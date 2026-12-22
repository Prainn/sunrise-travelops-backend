import {
  NOTIFICATION_TYPES,
  type NotificationType,
} from '../notifications/notification-settings';
import { formatInquiryFollowUpReminder } from './inquiry-follow-up-reminder';
import { simulatedLedgerReminder } from './ledger-reminder';
import { formatGuestReplyReminder } from './guest-reply-reminder';
import { formatMailReminder } from './mail-reminder';
import { formatWhatsAppReminder } from './whatsapp-reminder';

export function formatFeishuTestReminder(template: NotificationType): string {
  switch (template) {
    case 'mail_no_reply':
    case 'whatsapp_no_reply':
      return [
        '【模拟提醒】',
        formatGuestReplyReminder(
          template,
          '示例客户',
          '云南定制行程咨询',
          new Date('2026-01-15T01:30:00Z'),
          undefined,
          Date.parse('2026-01-18T01:34:00Z'),
        ),
        '以上为模拟会话数据，仅用于测试提醒，无需处理。',
      ].join('\n');
    case 'mail_assignment':
    case 'mail_reply':
    case 'mail_unassigned':
      return [
        '【模拟提醒】',
        formatMailReminder(
          '示例客户',
          '云南定制行程咨询',
          new Date('2026-01-15T01:30:00Z'),
          undefined,
          template === 'mail_assignment'
            ? '邮件分配给你'
            : NOTIFICATION_TYPES[template],
        ),
        '以上为模拟会话数据，仅用于测试提醒，无需处理。',
      ].join('\n');
    case 'linxi_ledger_review':
      return simulatedLedgerReminder('review');
    case 'linxi_ledger_operate':
      return simulatedLedgerReminder('operate');
    case 'website_ledger_review':
      return simulatedLedgerReminder('review', 'website');
    case 'website_ledger_operate':
      return simulatedLedgerReminder('operate', 'website');
    case 'trip_card':
      return '【模拟提醒】请补全已确认行程的卡片资料。无需处理。';
    case 'inquiry_follow_up':
      return [
        '【模拟提醒】',
        formatInquiryFollowUpReminder('TEST-0001', '2026-01-15T02:00:00Z'),
        '以上为模拟询盘数据，仅用于测试提醒，无需处理。',
      ].join('\n');
    case 'whatsapp_unassigned':
    case 'whatsapp_message':
    case 'whatsapp_assignment':
      return [
        '【模拟提醒】',
        formatWhatsAppReminder({
          type: template,
          previous_owner_id: null,
          name: '示例客户',
          message_count:
            template === 'whatsapp_message'
              ? 2
              : template === 'whatsapp_unassigned'
                ? 1
                : 0,
          kind: 'text',
          text: '你好，想了解云南的定制行程。',
          occurred_at: new Date('2026-01-15T01:30:00Z'),
        }),
        '以上为模拟会话数据，仅用于测试提醒，无需处理。',
      ].join('\n');
  }
}
