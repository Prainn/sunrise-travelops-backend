import { NOTIFICATION_TYPES } from '../notifications/notification-settings';

export function formatGuestReplyReminder(
  type: 'mail_no_reply' | 'whatsapp_no_reply',
  name: string,
  subject: string,
  sentAt: Date,
  url?: string,
  now = Date.now(),
) {
  const minutes = Math.floor((now - sentAt.getTime()) / 60000);
  const clean = (s: string) =>
    Array.from(s.replace(/\s+/gu, ' ').trim()).slice(0, 120).join('');
  const mail = type === 'mail_no_reply';
  return [
    `【${NOTIFICATION_TYPES[type]}】`,
    `客人：${clean(name) || '未命名客户'}`,
    ...(mail ? [`邮件主题：${clean(subject) || '无主题'}`] : []),
    `上次发送（北京时间）：${sentAt.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}`,
    `已等待 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟，请及时跟进。`,
    ...(url ? [`查看${mail ? '邮件' : '会话'}：${url}`] : []),
  ].join('\n');
}
