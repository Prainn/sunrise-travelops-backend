import type { EntityManager } from 'typeorm';
import { readMailCustomerNotes } from '../mail/mail.customer-notes';
import type { WhatsappService } from '../whatsapp/whatsapp.service';
import type { WebsiteConfig } from '../website/website.types';
import type { Fields } from './form-preview';
import { fail, requireAction, type User } from './shared';

type Source =
  | { channel: 'mail'; id: string; messageId: string }
  | { channel: 'whatsapp'; id: string };

// Forms.access has already verified the live owner, version and create action.
// Do not fetch attachments, staff notes, quoted chains or outbound replies.
export async function intakeSource(
  m: EntityManager,
  u: User,
  source: Source,
  whatsapp: WhatsappService,
  cities: WebsiteConfig['cities'],
) {
  const { notes, messages } =
    source.channel === 'mail'
      ? await mailText(m, u, source)
      : await whatsapp.intakeText(source.id, u, m);
  const fields: Fields = {};
  if (notes.customerName) fields.customerName = notes.customerName;
  if (notes.contactInfo) fields.contactInfo = notes.contactInfo;
  if (notes.pax) fields.pax = notes.pax;
  if (notes.plannedDays) fields.plannedDays = notes.plannedDays;
  if (notes.startDate) fields.startDate = notes.startDate;
  if (notes.countryItemId) {
    const [country] = await m.query<{ name: string }[]>(
      'SELECT name FROM system_business_dictionary_items WHERE id=$1',
      [notes.countryItemId],
    );
    if (country) fields.country = country.name;
  }
  if (notes.destinations.length) {
    fields.destinations = notes.destinations.map((id) => {
      const city = cities.find((c) => c.id === id);
      if (!city) fail('工作台目的地已变更，请先核对客户资料');
      return city.nameZh;
    });
  }
  // Keep the exact original locally. A multi-message conversation is reviewed
  // as text in time order, never silently truncated to the newest replies.
  const inbound = messages.reverse().map((row) => row.body);
  const original = notes.requirements;
  if (original) {
    const first = inbound[0];
    if (first && original.endsWith(first)) inbound[0] = original;
    else if (!inbound.includes(original)) inbound.unshift(original);
  }
  const content = inbound.join('\n\n');
  if (
    messages.length > 100 ||
    content.length > 20000 ||
    original.length > 20000
  )
    fail('会话内容过长，请改为粘贴本次询价的相关内容。', 400);
  if (!content.trim()) fail('没有可提取的客户文字，请直接输入出行需求。', 400);
  fields.originalMessage = content;
  fields.contactChannel = source.channel === 'mail' ? 'Email' : 'WhatsApp';
  // An absent tracking value must not override the customer's referral.
  if ('acquisitionSource' in notes && notes.acquisitionSource.trim())
    fields.acquisitionSource = notes.acquisitionSource.trim();
  return {
    fields,
    content,
    receivedAt: 'receivedAt' in notes ? notes.receivedAt : null,
  };
}

async function mailText(
  m: EntityManager,
  u: User,
  source: Extract<Source, { channel: 'mail' }>,
) {
  requireAction(u, 'mail:thread:list');
  const notes = await readMailCustomerNotes(m, source.id, source.messageId);
  const messages = await m.query<{ body: string }[]>(
    `SELECT coalesce(authored_body,body) AS body FROM mail_messages
       WHERE thread_id=$1 AND direction='inbound' AND state='received' AND deleted_at IS NULL
       AND nullif(trim(coalesce(authored_body,body)),'') IS NOT NULL
       ORDER BY occurred_at DESC,id DESC LIMIT 101`,
    [source.id],
  );
  return { notes, messages };
}
