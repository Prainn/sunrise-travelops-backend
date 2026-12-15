import { wakeAfterCommit } from '../notifications/notification-poller';
import { EntityManager } from 'typeorm';
import { notificationPolicy } from '../notifications/notification-settings';
import { websiteNotificationRecipients } from '../notifications/website-notification-recipients';
import { INBOX_FOLDER } from './mail-runtime.service';

export async function enqueueMailInbound(
  manager: EntityManager,
  mailbox: string,
  threadId: string,
  messageId: string,
  occurredAt: Date,
  firstInbound: boolean,
) {
  // The original mailbox scan can include mail received before notices were enabled.
  const [eligible] = await manager.query<{ owner_id: string | null }[]>(
    `SELECT t.owner_id FROM mail_threads t JOIN mail_sync s ON s.mailbox=t.mailbox AND s.folder=$2
     WHERE t.id=$1 AND t.mailbox=$3 AND $4>=s.notify_after`,
    [threadId, INBOX_FOLDER, mailbox, occurredAt],
  );
  if (!eligible) return;
  const type =
    firstInbound && !eligible.owner_id ? 'mail_unassigned' : 'mail_reply';
  const policy = await notificationPolicy(
    manager,
    type,
    type === 'mail_reply' ? occurredAt : undefined,
  );
  if (!policy.enabled) return;
  const recipients = await websiteNotificationRecipients(
    manager,
    eligible.owner_id,
    type,
  );
  for (const recipient of recipients) {
    if (type === 'mail_reply') {
      await manager.query(
        `INSERT INTO mail_reply_deliveries(thread_id,first_message_id,owner_id,recipient_id,open_id,next_attempt_at,digest_at)
         VALUES($1,$2,$3,$4,$5,coalesce($6::timestamptz,now()),$6) ON CONFLICT(first_message_id,open_id) DO NOTHING`,
        [
          threadId,
          messageId,
          eligible.owner_id,
          recipient.id,
          recipient.openId,
          policy.resume,
        ],
      );
      continue;
    }
    await manager.query(
      `INSERT INTO mail_notification_deliveries(thread_id,first_message_id,recipient_id,open_id,next_attempt_at,digest_at)
       VALUES($1,$2,$3,$4,coalesce($5::timestamptz,now()),$5) ON CONFLICT(thread_id,open_id) DO NOTHING`,
      [threadId, messageId, recipient.id, recipient.openId, policy.resume],
    );
  }
  if (recipients.length && !policy.resume) wakeAfterCommit(manager, 'mail');
}

export async function enqueueMailAssignment(
  manager: EntityManager,
  threadId: string,
  assignmentId: string,
  ownerId: string,
) {
  // Invalidate the previous event even if this thread later returns to the same owner.
  for (const table of ['mail_assignment_deliveries', 'mail_reply_deliveries'])
    await manager.query(
      `UPDATE ${table} SET status='skipped',error_code='ASSIGNMENT_CHANGED'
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
  if (!policy.resume) wakeAfterCommit(manager, 'mail');
}
