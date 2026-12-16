import {
  escapeHtml,
  renderReplyContent,
  type ReplyTextRun,
} from './mail-format';
import { MAILBOX } from './mail.types';

export function signatureImageCid(image: string) {
  return 'lynxtour-' + image + '@lynxtour.cn';
}

const CONTACTS = [
  {
    icon: 'whatsapp',
    label: 'WhatsApp: +86 132 1168 5553',
    href: 'https://wa.me/8613211685553',
  },
  { icon: 'email', label: 'Email: ' + MAILBOX, href: 'mailto:' + MAILBOX },
  {
    icon: 'website',
    label: 'Website: www.lynxtour.cn',
    href: 'https://lynxtour.cn/',
  },
];

export const SIGNATURE_IMAGES = [
  'signature',
  ...CONTACTS.map(({ icon }) => icon),
];

export function signatureCard(name: string) {
  return {
    name,
    role: 'Travel Consultant',
    brand: 'Lynxtour',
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
  const contacts = card.contacts
    .map(
      ({ icon, label, href }) =>
        `<a href="${href}" style="display:inline-block;color:#111111;text-decoration:none"><img src="cid:${signatureImageCid(icon)}" width="14" height="14" alt="" style="vertical-align:middle;border:0"> ${escapeHtml(label)}</a>`,
    )
    .join(' <span style="color:#c7b692">·</span> ');
  const html = `<table role="presentation" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="max-width:100%;background:#fff;color:#111111;font-family:Georgia,'Times New Roman',serif">
<tr><td colspan="2" height="20" style="height:20px;mso-line-height-rule:exactly;line-height:20px;font-size:1px">&nbsp;</td></tr>
<tr><td valign="middle" style="padding-right:14px;border-right:1px solid #997b3a"><img src="cid:${signatureImageCid('signature')}" class="lynxtour-signature-logo" alt="Lynx Tour" width="100" style="display:block;width:100px;max-width:none;height:auto"></td>
<td valign="middle" style="padding-left:16px;overflow-wrap:anywhere">
<div style="font-size:26px;line-height:1.1"><strong>${escapeHtml(name)}</strong></div>
<div style="margin-top:4px;font-size:16px;color:#1e1e1e">${card.role} &nbsp;·&nbsp; <strong style="color:#1a1210">${card.brand}</strong></div>
<div style="margin-top:3px;font-size:14px;color:#262626">${escapeHtml(card.description)}</div>
<div style="margin-top:8px;font:13px/1.5 Arial,sans-serif">${contacts}</div>
<div style="margin-top:6px;padding-top:5px;border-top:1px solid #e3dac8;color:#4d4036;font-size:11px">${card.footer}</div>
</td></tr></table>`;
  return {
    bodyText: body.trimEnd() + '\n\n' + mailSignature(name),
    bodyHtml:
      '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>@media screen and (min-width:640px){.lynxtour-signature-logo{width:90px!important}}</style></head><body>' +
      '<div style="font:14px/1.5 Arial,sans-serif;color:#111111;white-space:pre-wrap">' +
      renderReplyContent(
        content ?? [{ insert: body.replace(/\r\n/g, '\n') + '\n' }],
      ) +
      '</div>' +
      html +
      `<!--travelops-reply:${replyId}--></body></html>`,
  };
}
