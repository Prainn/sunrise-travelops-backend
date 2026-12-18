import type { EntityManager } from 'typeorm';
import {
  indexSignedMail,
  signatureLogo,
  type SignedMail,
} from './mail-reading';
import { mailFail } from './mail.types';

// The caller holds the thread lock. Keep synchronization IDs and business links intact.
export async function deleteLocalMail(
  manager: EntityManager,
  threadId: string,
  messageId: string,
  actorId: string,
  quotePosition?: number,
) {
  if (quotePosition !== undefined) {
    const rows = await manager.query<{ fingerprint: Buffer }[]>(
      `SELECT mail_quote_fingerprint(q.sender,q.sent_at_text,q.body) AS fingerprint
       FROM mail_visible_quotes q JOIN mail_messages m ON m.id=q.message_id
       WHERE m.thread_id=$1 AND m.id=$2 AND m.state IN ('received','sent') AND q.position=$3`,
      [threadId, messageId, quotePosition],
    );
    if (!rows.length) mailFail('NOT_FOUND', '引用邮件不存在', 404);
    await manager.query(
      'INSERT INTO mail_hidden_quotes(thread_id,fingerprint) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [threadId, rows[0].fingerprint],
    );
    await manager.query(
      'UPDATE mail_threads SET version=version+1 WHERE id=$1',
      [threadId],
    );
    return { threadId, empty: false };
  }
  const [updated] = await manager.query<[{ signed: boolean }[], number]>(
    `UPDATE mail_messages SET deleted_at=now(),is_read=true,version=version+1
       WHERE thread_id=$1 AND id=$2 AND deleted_at IS NULL AND state IN ('received','sent')
       RETURNING state='sent' AND signature IS NOT NULL AS signed`,
    [threadId, messageId],
  );
  if (!updated.length) mailFail('NOT_FOUND', '已收发邮件不存在', 404);
  // Include competing sends within two minutes so an ambiguous quote stays visible.
  if (updated[0].signed) {
    const sent = await manager.query<(SignedMail & { id: string })[]>(
      `SELECT s.id,s.state,s.sender,s.signature,s.body,s.authored_body AS "authoredBody",s.internet_id AS "internetId",
         to_char(s.occurred_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI') AS "occurredMinute",
         coalesce((SELECT jsonb_agg(jsonb_build_object('fileName',file_name))
           FROM mail_attachments WHERE message_id=s.id AND removed_at IS NULL),'[]') AS attachments
       FROM mail_messages s JOIN mail_messages target ON target.id=$2 AND target.thread_id=s.thread_id
       WHERE s.thread_id=$1 AND s.state='sent' AND (s.id=$2 OR s.deleted_at IS NULL)
         AND abs(extract(epoch FROM s.occurred_at-target.occurred_at)) < 180`,
      [threadId, messageId],
    );
    const findSigned = indexSignedMail(sent);
    const quotes = await manager.query<
      {
        sender: string;
        sentAt: string;
        body: string;
        refs: string[];
        fingerprint: Buffer;
      }[]
    >(
      `SELECT q.sender,q.sent_at_text AS "sentAt",q.body,m.refs,
          mail_quote_fingerprint(q.sender,q.sent_at_text,q.body) AS fingerprint
        FROM mail_visible_quotes q JOIN mail_messages m ON m.id=q.message_id
        WHERE m.thread_id=$1 AND m.state IN ('received','sent') AND strpos(q.body,$2)>0`,
      [threadId, signatureLogo],
    );
    const hidden = quotes
      .filter((q) => {
        const index = findSigned(q, q.refs);
        return index !== undefined && sent[index].id === messageId;
      })
      .map((q) => q.fingerprint);
    if (hidden.length)
      await manager.query(
        'INSERT INTO mail_hidden_quotes(thread_id,fingerprint) SELECT $1,unnest($2::bytea[]) ON CONFLICT DO NOTHING',
        [threadId, hidden],
      );
  }
  await manager.query(
    `INSERT INTO mail_hidden_quotes(thread_id,fingerprint)
       SELECT m.thread_id,mail_quote_fingerprint(m.sender->>'email',
         to_char(m.occurred_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI'),text.body)
       FROM mail_messages m CROSS JOIN LATERAL (VALUES(coalesce(m.authored_body,m.body)),
        (CASE WHEN nullif(m.signature,'') IS NOT NULL THEN coalesce(m.authored_body,m.body)||chr(10)||m.signature END)) text(body)
       WHERE m.id=$1 AND m.sender->>'email' IS NOT NULL AND text.body IS NOT NULL ON CONFLICT DO NOTHING`,
    [messageId],
  );
  await manager.query(
    'UPDATE mail_attachments SET removed_at=now(),retry_at=now() WHERE message_id=$1 AND removed_at IS NULL',
    [messageId],
  );
  for (const table of [
    'mail_notification_deliveries',
    'mail_assignment_deliveries',
    'mail_reply_deliveries',
  ])
    await manager.query(
      `UPDATE ${table} SET status='skipped',error_code='MESSAGE_DELETED'
         WHERE thread_id=$1 AND first_message_id=$2 AND status IN ('pending','sending')`,
      [threadId, messageId],
    );
  const [remaining] = await manager.query<
    { occurred_at: Date; visible: boolean }[]
  >(
    `SELECT occurred_at, bool_or(state IN ('received','sent') OR actor_id=$2) OVER () AS visible
     FROM mail_messages WHERE thread_id=$1 AND deleted_at IS NULL
     ORDER BY (state IN ('received','sent')) DESC,occurred_at DESC,id DESC LIMIT 1`,
    [threadId, actorId],
  );
  await manager.query(
    `UPDATE mail_threads SET version=version+1,has_inbound=$2,last_at=coalesce($3,last_at),
      subject=coalesce((SELECT subject FROM mail_messages WHERE thread_id=$1 AND deleted_at IS NULL
        AND state IN ('received','sent') ORDER BY (direction='inbound') DESC,occurred_at,id LIMIT 1),subject)
     WHERE id=$1`,
    [threadId, !!remaining, remaining?.occurred_at ?? null],
  );
  return { threadId, empty: !remaining?.visible };
}
