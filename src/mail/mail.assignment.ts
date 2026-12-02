import { EntityManager } from 'typeorm';
import { enqueueMailAssignment } from './mail-notifications';
import { mailFail } from './mail.types';

export async function mailAssignmentBlock(
  manager: EntityManager,
  thread: { id: string; assignmentLocked: boolean },
) {
  if (thread.assignmentLocked) return 'locked';
  const [pending] = await manager.query<{ state: string }[]>(
    `SELECT state FROM mail_messages WHERE thread_id=$1 AND state IN ('preparing','sending','unknown')
     ORDER BY (state='unknown') DESC LIMIT 1`,
    [thread.id],
  );
  if (!pending) return null;
  return pending.state === 'unknown' ? 'send_unknown' : 'sending';
}

export async function assertMailAssignable(
  manager: EntityManager,
  thread: { id: string; assignmentLocked: boolean },
) {
  const reason = await mailAssignmentBlock(manager, thread);
  if (reason === 'locked')
    mailFail('CONFLICT', '已生成台账或成团，不能改派', 409);
  if (reason) mailFail('CONFLICT', '请先核实正在发送的邮件', 409);
}
export async function recordMailAssignment(
  manager: EntityManager,
  id: string,
  previous: string | null,
  owner: string,
  reason: string,
  actor: string,
) {
  await manager.query(
    'UPDATE mail_threads SET owner_id=$2,version=version+1 WHERE id=$1',
    [id, owner],
  );
  const [assignment] = await manager.query<{ id: string }[]>(
    'INSERT INTO mail_assignments(thread_id,previous_owner_id,owner_id,reason,actor_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [id, previous, owner, reason, actor],
  );
  await enqueueMailAssignment(manager, id, assignment.id, owner);
}
