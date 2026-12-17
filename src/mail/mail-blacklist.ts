import type { EntityManager } from 'typeorm';
import type { RemoteMail } from './alimail.provider';
import { MAILBOX, mailFail } from './mail.types';

// Take the same lock before the thread lock in both ingestion and blocking.
export async function lockSender(
  m: EntityManager,
  mailbox: string,
  sender: string,
) {
  await m.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
    mailbox,
    sender,
  ]);
}
export async function suppressInbound(m: EntityManager, mail: RemoteMail) {
  const sender = mail.sender.email.trim().toLowerCase();
  await lockSender(m, MAILBOX, sender);
  const [blocked] = await m.query<{ blocked: boolean }[]>(
    `
 SELECT EXISTS(SELECT 1 FROM mail_sender_blocks WHERE mailbox=$1 AND sender=$2
   AND (released_at IS NULL OR ($3::timestamptz>=blocked_at AND $3::timestamptz<=released_at)))
 OR EXISTS(SELECT 1 FROM mail_suppressed_ids WHERE mailbox=$1 AND provider_id=$4) AS blocked`,
    [MAILBOX, sender, mail.occurredAt, mail.providerId],
  );
  if (!blocked.blocked) return false;
  await m.query(
    'INSERT INTO mail_suppressed_ids(mailbox,provider_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
    [MAILBOX, mail.providerId],
  );
  return true;
}

export async function blockThread(
  m: EntityManager,
  thread: string,
  mailbox: string,
  sender: string,
) {
  const [busy] = await m.query<{ id: string }[]>(
    "SELECT id FROM mail_messages WHERE thread_id=$1 AND deleted_at IS NULL AND state IN ('preparing','sending','unknown') LIMIT 1",
    [thread],
  );
  if (busy)
    mailFail('CONFLICT', '有邮件正在发送或发送结果待确认，请核对后再拉黑', 409);
  const [block] = await m.query<{ id: string }[]>(
    `INSERT INTO mail_sender_blocks(mailbox,sender)
 VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id`,
    [mailbox, sender],
  );
  if (!block) mailFail('CONFLICT', '该地址已在黑名单中，请刷新', 409);
  await m.query(
    `UPDATE mail_threads SET has_inbound=false,blocked_at=clock_timestamp(),archived=true,version=version+1 WHERE id=$1`,
    [thread],
  );
  await m.query(
    `UPDATE mail_messages SET deleted_at=now(),is_read=true,version=version+1 WHERE thread_id=$1 AND deleted_at IS NULL`,
    [thread],
  );
  await m.query(
    `UPDATE mail_attachments a SET removed_at=now(),retry_at=now() FROM mail_messages m WHERE m.thread_id=$1 AND a.message_id=m.id AND a.removed_at IS NULL`,
    [thread],
  );
  for (const table of [
    'mail_notification_deliveries',
    'mail_assignment_deliveries',
    'mail_reply_deliveries',
  ])
    await m.query(
      `UPDATE ${table} SET status='skipped',error_code='MESSAGE_DELETED' WHERE thread_id=$1 AND status IN ('pending','sending')`,
      [thread],
    );
  return { id: block.id, threadId: thread, mailbox, sender };
}
