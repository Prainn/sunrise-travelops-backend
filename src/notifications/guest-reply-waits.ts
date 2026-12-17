import { EntityManager } from 'typeorm';
import {
  eligibleWebsiteNotificationRecipient,
  NotificationRecipient,
} from './website-notification-recipients';

export type GuestReplyType = 'mail_no_reply' | 'whatsapp_no_reply';
export interface GuestWait {
  outbound_id: string;
  type: GuestReplyType;
  sent_at: Date;
  conversation_id: string;
  owner_id: string | null;
  name: string;
  subject: string;
  mailbox: string;
  reason: string | null;
}

// The two inquiry_id columns are unique. Resolve the pair from current explicit links,
// including links made after a send. Never match two NULLs or infer links from an address.
export function guestWaits(manager: EntityManager, ids: string[]) {
  return manager.query<GuestWait[]>(
    `
    WITH sources AS (
      SELECT w.*,t.owner_id,t.mailbox,m.subject,t.id AS mail_id,c.id AS wa_id,
        coalesce(nullif(t.manual_customer_name,''),nullif(t.customer_name,''),t.customer_email) AS name,
        t.has_inbound AND NOT t.archived AND m.deleted_at IS NULL AND m.state='sent' AS active
      FROM guest_reply_waits w JOIN mail_threads t ON t.id=w.conversation_id
        JOIN mail_messages m ON m.id=w.outbound_id
        LEFT JOIN whatsapp_conversations c ON c.inquiry_id=t.inquiry_id
      WHERE w.type='mail_no_reply' AND w.outbound_id=ANY($1::uuid[])
      UNION ALL
      SELECT w.*,c.owner_id,NULL,NULL,t.id,c.id,
        coalesce(nullif(p.manual_name,''),'@'||p.username,nullif(btrim(p.name),''),p.phone,p.bsuid,''),
        c.state='open' AND m.status IN ('sent','delivered','read') AND NOT EXISTS
          (SELECT 1 FROM whatsapp_events e WHERE e.message_id=m.id AND e.kind='history_import')
      FROM guest_reply_waits w JOIN whatsapp_conversations c ON c.id=w.conversation_id
        JOIN whatsapp_contacts p ON p.id=c.contact_id JOIN whatsapp_messages m ON m.id=w.outbound_id
        LEFT JOIN mail_threads t ON t.inquiry_id=c.inquiry_id
      WHERE w.type='whatsapp_no_reply' AND w.outbound_id=ANY($1::uuid[])
    )
    SELECT s.*,CASE
      WHEN s.cancelled OR NOT s.active THEN 'SOURCE_INACTIVE'
      WHEN s.due_at>=now() THEN 'NOT_DUE'
      -- A later send supersedes this wait even when its own notification was switched off.
      WHEN EXISTS(SELECT 1 FROM mail_messages m WHERE m.thread_id=s.mail_id AND m.direction='outbound'
        AND m.state='sent' AND NOT m.automated AND (m.occurred_at,m.id)>(s.sent_at,s.outbound_id))
        OR EXISTS(SELECT 1 FROM whatsapp_messages m WHERE m.conversation_id=s.wa_id AND m.direction='outbound'
          AND (coalesce(m.confirmed_sent_at,m.occurred_at),m.id)>(s.sent_at,s.outbound_id)
          AND m.kind NOT IN ('reaction','edit','system') AND m.status IN ('sent','delivered','read') AND NOT EXISTS
            (SELECT 1 FROM whatsapp_events e WHERE e.message_id=m.id AND e.kind='history_import'))
        THEN 'SUPERSEDED'
      WHEN EXISTS(SELECT 1 FROM mail_messages m WHERE m.thread_id=s.mail_id AND m.direction='inbound'
          AND m.state='received' AND NOT m.automated AND m.occurred_at>s.sent_at)
        OR EXISTS(SELECT 1 FROM whatsapp_messages m WHERE m.conversation_id=s.wa_id AND m.direction='inbound'
          AND m.source='customer' AND m.kind NOT IN ('reaction','edit','system') AND m.occurred_at>s.sent_at
          AND NOT EXISTS(SELECT 1 FROM whatsapp_events e WHERE e.message_id=m.id AND e.kind='history_import'))
        THEN 'GUEST_REPLIED' END AS reason
    FROM sources s`,
    [ids],
  );
}

export async function routeGuestWait(
  manager: EntityManager,
  wait: GuestWait,
  digestAt: Date | null,
) {
  const rows = await manager.query<
    (NotificationRecipient & { active: boolean })[]
  >(
    `SELECT u.id,u.username,u.feishu_open_id AS "openId",u.status='enabled' AND u.deleted_at IS NULL AS active,
       (SELECT settings FROM identity_access_settings WHERE identity_id=i.id) AS settings,array_agg(DISTINCT r.code) AS roles
     FROM users u JOIN user_identities i ON i.user_id=u.id AND i.scope='website'
       JOIN identity_roles ir ON ir.identity_id=i.id JOIN roles r ON r.id=ir.role_id AND r.is_enabled
     WHERE $1::uuid IS NULL OR u.id=$1 GROUP BY u.id,i.id
     HAVING $1::uuid IS NOT NULL OR bool_or(r.code='BUSINESS_MANAGER')`,
    [wait.owner_id],
  );
  const recipients = new Map<string, string | null>();
  const skipped = new Set<string>();
  for (const row of rows) {
    if (!row.active) skipped.add('ACCOUNT_DISABLED');
    else if (!row.openId?.trim()) skipped.add('FEISHU_NOT_BOUND');
    else if (
      !eligibleWebsiteNotificationRecipient(row, wait.owner_id, wait.type)
    )
      skipped.add('NOTIFICATION_FORBIDDEN');
    else recipients.set(row.openId, recipients.has(row.openId) ? null : row.id);
  }
  if (!rows.length) skipped.add('RECIPIENT_UNAVAILABLE');
  if (recipients.size)
    await manager.query(
      `INSERT INTO guest_reply_deliveries(outbound_id,owner_id,open_id,digest_at,recipient_id)
      SELECT $1,$2,open_id,$3,recipient_id FROM unnest($4::text[],$5::uuid[]) AS r(open_id,recipient_id)
      ON CONFLICT(outbound_id,open_id) DO UPDATE SET owner_id=excluded.owner_id,recipient_id=excluded.recipient_id,
        status='pending',error_code=NULL,digest_at=excluded.digest_at,digest_id=NULL
      WHERE guest_reply_deliveries.status='skipped' AND guest_reply_deliveries.error_code='ASSIGNMENT_CHANGED'`,
      [
        wait.outbound_id,
        wait.owner_id,
        digestAt,
        [...recipients.keys()],
        [...recipients.values()],
      ],
    );
  return [...skipped].join(',') || null;
}

export async function rerouteGuestWait(
  manager: EntityManager,
  wait: GuestWait,
  slot: Date | null,
) {
  const [changed] = await manager.query<
    [{ digest_id: string | null }[], number]
  >(
    `UPDATE guest_reply_deliveries d SET status='skipped',error_code='ASSIGNMENT_CHANGED'
      WHERE outbound_id=$1 AND owner_id IS DISTINCT FROM $2::uuid AND status='pending'
      AND (digest_id IS NULL OR EXISTS(SELECT 1 FROM feishu_notification_digests g WHERE g.id=d.digest_id AND g.status='retry'))
      RETURNING digest_id`,
    [wait.outbound_id, wait.owner_id],
  );
  if (!changed.length) return;
  const retries = changed.flatMap((row) =>
    row.digest_id ? [row.digest_id] : [],
  );
  if (retries.length)
    await manager.query(
      `UPDATE feishu_notification_digests g SET status='skipped' WHERE id=ANY($1::uuid[]) AND status='retry'
      AND NOT EXISTS(SELECT 1 FROM feishu_pending_digest_items_with_guest_waits WHERE digest_id=g.id)`,
      [retries],
    );
  const [started] = await manager.query<{ id: string }[]>(
    `SELECT id FROM guest_reply_deliveries WHERE outbound_id=$1 AND status IN ('sent','unknown','sending') LIMIT 1`,
    [wait.outbound_id],
  );
  if (started || wait.reason) return;
  const error = await routeGuestWait(manager, wait, slot);
  await manager.query(
    'UPDATE guest_reply_waits SET error_code=$2 WHERE outbound_id=$1',
    [wait.outbound_id, error],
  );
}

// Re-route before grouping by Open ID, including changes between a failed attempt and retry.
export async function rerouteGuestDigests(manager: EntityManager) {
  const changed = await manager.query<
    { outbound_id: string; digest_at: Date }[]
  >(
    `SELECT DISTINCT d.outbound_id,d.digest_at FROM guest_reply_deliveries d
      JOIN guest_reply_waits w USING(outbound_id)
      LEFT JOIN whatsapp_conversations c ON w.type='whatsapp_no_reply' AND c.id=w.conversation_id
      LEFT JOIN mail_threads t ON w.type='mail_no_reply' AND t.id=w.conversation_id
      LEFT JOIN feishu_notification_digests g ON g.id=d.digest_id
      WHERE d.status='pending' AND d.digest_at<=now() AND (d.digest_id IS NULL OR (g.status='retry' AND g.retry_at<=now()))
       AND d.owner_id IS DISTINCT FROM coalesce(c.owner_id,t.owner_id)`,
  );
  if (!changed.length) return;
  const slots = new Map(changed.map((row) => [row.outbound_id, row.digest_at]));
  for (const wait of await guestWaits(manager, [...slots.keys()]))
    await rerouteGuestWait(manager, wait, slots.get(wait.outbound_id)!);
}
