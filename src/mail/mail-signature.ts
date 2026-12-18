import {
  escapeHtml,
  renderReplyContent,
  type ReplyTextRun,
} from './mail-format';
import { MAILBOX } from './mail.types';

// 两个环境共用生产 OSS 的公开品牌资源，邮件中的链接不设过期时间。
function signatureImageUrl(id: string) {
  return `https://media.sunrisevacation.cn/prod/upload/${id}/original.png`;
}

const CONTACTS = [
  {
    icon: 'whatsapp',
    iconUrl: signatureImageUrl('a966be6c-43eb-4d1f-ae3f-cbe7c6e194b9'),
    label: 'WhatsApp: +86 132 1168 5553',
    href: 'https://wa.me/8613211685553',
  },
  {
    icon: 'email',
    iconUrl: signatureImageUrl('e3ae8e75-5627-436c-8284-fa09e8ca53f1'),
    label: 'Email: ' + MAILBOX,
    href: 'mailto:' + MAILBOX,
  },
  {
    icon: 'website',
    iconUrl: signatureImageUrl('bdefe08f-d601-49e3-a9be-98028afaaaec'),
    label: 'Website: www.lynxtour.cn',
    href: 'https://lynxtour.cn/',
  },
];

export function signatureCard(name: string) {
  return {
    name,
    role: 'Travel Consultant',
    brand: 'Lynxtour',
    logoUrl: signatureImageUrl('019cb9a3-1e2e-44ec-8da6-d119d2f8c052'),
    description:
      'Bespoke Private Tours & Tailor-Made Journeys in Yunnan, China',
    contacts: CONTACTS,
    footer:
      'HANDCRAFTED ITINERARIES · ROUND-THE-CLOCK CONCIERGE SUPPORT · 100% PRIVATE TOURS',
  };
}

export function mailSignature(name: string) {
  const card = signatureCard(name);
  return [
    card.name,
    card.role + ' · ' + card.brand,
    card.description,
    ...card.contacts.map(({ label }) => label),
    card.footer,
  ].join('\n');
}

export function replyBody(
  body: string,
  name: string,
  replyId: string,
  content?: ReplyTextRun[] | null,
) {
  const card = signatureCard(name);
  // 每组图文用单元格居中，窄屏按组换行。经典 Outlook 用外层表格保持横排。
  const contacts = card.contacts
    .map(({ iconUrl, label, href }, index) => {
      const link = `href="${href}" style="color:#111111;text-decoration:none"`;
      return `<table role="presentation" class="lynxtour-contact" cellpadding="0" cellspacing="0" border="0" style="display:inline-table;vertical-align:middle;border-collapse:collapse;mso-table-lspace:0pt;mso-table-rspace:0pt"><tr>
${index ? '<td class="lynxtour-separator" valign="middle" style="padding:0 4px;color:#c7b692;font:13px/20px Arial,sans-serif">·</td>' : ''}
<td valign="middle" width="14" style="font-size:0;line-height:0"><a ${link}><img src="${iconUrl}" width="14" height="14" alt="" style="display:block;border:0"></a></td>
<td valign="middle" style="padding-left:4px;font:13px/20px Arial,sans-serif;mso-line-height-rule:exactly"><a ${link}>${escapeHtml(label)}</a></td>
</tr></table>`;
    })
    .join('<!--[if mso]></td><td valign="middle"><![endif]-->');
  const html = `<table role="presentation" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="max-width:100%;background:#fff;color:#111111;font-family:Georgia,'Times New Roman',serif">
<tr><td colspan="2" height="20" style="height:20px;mso-line-height-rule:exactly;line-height:20px;font-size:1px">&nbsp;</td></tr>
<tr><td valign="middle" style="padding-right:14px;border-right:1px solid #997b3a"><img src="${card.logoUrl}" class="lynxtour-signature-logo" alt="Lynx Tour" width="100" style="display:block;width:100px;max-width:none;height:auto"></td>
<td valign="middle" style="padding-left:16px;overflow-wrap:anywhere">
<div style="font-size:26px;line-height:1.1"><strong>${escapeHtml(name)}</strong></div>
<div style="margin-top:4px;font-size:16px;color:#1e1e1e">${card.role} &nbsp;·&nbsp; <strong style="color:#1a1210">${card.brand}</strong></div>
<div style="margin-top:3px;font-size:14px;color:#262626">${escapeHtml(card.description)}</div>
<div style="margin-top:8px;font-size:0;line-height:0">
<!--[if mso]><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td valign="middle"><![endif]-->
${contacts}
<!--[if mso]></td></tr></table><![endif]-->
</div>
<div style="margin-top:6px;padding-top:5px;border-top:1px solid #e3dac8;color:#4d4036;font-size:11px">${card.footer}</div>
</td></tr></table>`;
  return {
    bodyText: body.trimEnd() + '\n\n' + mailSignature(name),
    bodyHtml:
      '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>@media screen and (min-width:640px){.lynxtour-signature-logo{width:90px!important}}@media screen and (max-width:700px){.lynxtour-contact{display:table!important}.lynxtour-separator{display:none!important}}</style></head><body>' +
      '<div style="font:14px/1.5 Arial,sans-serif;color:#111111;white-space:pre-wrap">' +
      renderReplyContent(
        content ?? [{ insert: body.replace(/\r\n/g, '\n') + '\n' }],
      ) +
      '</div>' +
      html +
      `<!--travelops-reply:${replyId}--></body></html>`,
  };
}
