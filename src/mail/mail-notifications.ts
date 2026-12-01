import { EntityManager } from 'typeorm';
import { notificationPolicy } from '../notifications/notification-settings';
import { websiteNotificationRecipients } from '../notifications/website-notification-recipients';
import { INBOX_FOLDER } from './mail-runtime.service';

export async function enqueueMailUnassigned(
  manager: EntityManager,
  mailbox: string,
  threadId: string,
  messageId: string,
  occurredAt: Date,
) {
  // The original mailbox scan can include mail received before notices were enabled.
  const [eligible] = await manager.query<{ id: string }[]>(
    `SELECT t.id FROM mail_threads t JOIN mail_sync s ON s.mailbox=t.mailbox AND s.folder=$2
     WHERE t.id=$1 AND t.mailbox=$3 AND t.owner_id IS NULL AND $4>=s.notify_after`,
    [threadId, INBOX_FOLDER, mailbox, occurredAt],
  );
  if (!eligible) return;
  const policy = await notificationPolicy(manager, 'mail_unassigned');
  if (!policy.enabled) return;
  const recipients = await websiteNotificationRecipients(
    manager,
    null,
    'mail_unassigned',
  );
  for (const recipient of recipients)
    await manager.query(
      `INSERT INTO mail_notification_deliveries(thread_id,first_message_id,recipient_id,open_id,next_attempt_at,digest_at)
       VALUES($1,$2,$3,$4,coalesce($5::timestamptz,now()),$5) ON CONFLICT(thread_id,open_id) DO NOTHING`,
      [threadId, messageId, recipient.id, recipient.openId, policy.resume],
    );
}

export async function enqueueMailAssignment(
  manager: EntityManager,
  threadId: string,
  assignmentId: string,
  ownerId: string,
) {
  // Invalidate the previous event even if this thread later returns to the same owner.
  await manager.query(
    `UPDATE mail_assignment_deliveries SET status='skipped',error_code='ASSIGNMENT_CHANGED'
     WHERE thread_id=$1 AND status IN ('pending','sending')
       AND NOT EXISTS (SELECT 1 FROM feishu_notification_digests g WHERE g.id=digest_id AND g.status='sending')`,
    [threadId],
  );
  const policy = await notificationPolicy(manager, 'mail_assignment');
  if (!policy.enabled) return;
  const [recipient] = await websiteNotificationRecipients(
    manager,
    ownerId,
    'mail_assignment',
  );
  if (!recipient) return;
  await manager.query(
    `INSERT INTO mail_assignment_deliveries(assignment_id,thread_id,first_message_id,recipient_id,open_id,next_attempt_at,digest_at)
     SELECT $1,m.thread_id,m.id,$3,$4,coalesce($5::timestamptz,now()),$5
     FROM mail_messages m WHERE m.thread_id=$2 AND m.deleted_at IS NULL AND m.direction='inbound'
     ORDER BY m.occurred_at,m.id LIMIT 1 ON CONFLICT(assignment_id) DO NOTHING`,
    [assignmentId, threadId, ownerId, recipient.openId, policy.resume],
  );
}
