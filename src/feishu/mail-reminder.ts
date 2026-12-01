import { NOTIFICATION_TYPES } from '../notifications/notification-settings';

function summary(value: string) {
  const chars = Array.from(value.replace(/\s+/gu, ' ').trim());
  return chars.slice(0, 120).join('') + (chars.length > 120 ? '…' : '');
}

export function formatMailReminder(
  name: string,
  subject: string,
  occurredAt: Date,
  url?: string,
  assignment?: '分配' | '改派',
) {
  return [
    assignment
      ? `【邮件${assignment}给你】`
      : `【${NOTIFICATION_TYPES.mail_unassigned}】`,
    `客户：${summary(name) || '未命名客户'}`,
    `邮件主题：${summary(subject) || '无主题'}`,
    `收到时间：${occurredAt.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}`,
    ...(url ? [`查看邮件：${url}`] : []),
  ].join('\n');
}
