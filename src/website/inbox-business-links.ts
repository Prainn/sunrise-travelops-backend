import { userDisplayNameSql } from '../users/user-display-name';
import { IsBoolean, IsIn, IsOptional, IsUUID } from 'class-validator';
import { DataSource, EntityManager } from 'typeorm';
import { isFullAdministrator } from '../auth/account-access';
import type { AuthenticatedUser } from '../auth/auth.types';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { ChatVersionDto } from '../whatsapp/whatsapp.dto';
import { chatFail } from '../whatsapp/whatsapp.policy';
import { notifyWhatsappChange } from '../whatsapp/whatsapp-changes';

type Channel = 'whatsapp' | 'mail';
type Thread = {
  id: string;
  ownerId: string | null;
  inquiryId: string | null;
  version: number;
  state?: string;
};
type Load = (m: EntityManager, lock: boolean) => Promise<Thread>;
export class BusinessCandidateQuery extends PaginationQueryDto {
  @IsIn(['inquiry', 'ledger']) kind!: 'inquiry' | 'ledger';
}
export class LinkBusinessDto extends ChatVersionDto {
  @IsUUID() inquiryId!: string;
  @IsOptional() @IsUUID() ledgerId?: string;
  @IsBoolean() confirmAssignmentLock!: boolean;
}
const tables = {
  whatsapp: 'whatsapp_conversations',
  mail: 'mail_threads',
} as const;
function allOwners(u: AuthenticatedUser) {
  return (
    isFullAdministrator(u) ||
    (u.scope === 'website' && u.roles.includes('BUSINESS_MANAGER'))
  );
}
function has(u: AuthenticatedUser, p: string) {
  return u.permissions.includes(p);
}
export function linkActions(
  channel: Channel,
  t: Thread,
  u: AuthenticatedUser,
  hasLedger: boolean,
) {
  const editable =
    !!t.ownerId &&
    t.state !== 'archived' &&
    (allOwners(u) || t.ownerId === u.id) &&
    has(
      u,
      channel === 'mail'
        ? 'mail:thread:update'
        : 'whatsapp:conversation:update',
    ) &&
    has(u, 'website:inquiry:list');
  return {
    canLinkInquiry: editable && !t.inquiryId,
    canLinkLedger: editable && !hasLedger && has(u, 'ledger:direct:list'),
  };
}
function access(channel: Channel, t: Thread, u: AuthenticatedUser) {
  if (!t.ownerId || t.state === 'archived')
    chatFail('CONFLICT', '请先分配会话；历史咨询只读', 409);
  if (!linkActions(channel, { ...t, inquiryId: null }, u, false).canLinkInquiry)
    chatFail('AUTH_FORBIDDEN', '无权维护此会话的业务关联', 403);
}
const lockedInquiry = `EXISTS(SELECT 1 FROM tours WHERE source_module='website' AND inquiry_id=i.id)
 OR EXISTS(SELECT 1 FROM whatsapp_conversations WHERE inquiry_id=i.id AND assignment_locked_at IS NOT NULL)
 OR EXISTS(SELECT 1 FROM mail_threads WHERE inquiry_id=i.id AND assignment_locked)`;

interface Candidate {
  id: string;
  ownerId: string;
  ownerName: string;
  inquiryId: string | null;
  ledgerId: string | null;
  occupied: boolean;
  existingLedgerId: string | null;
  locksAssignment: boolean;
  unavailableInquiry: boolean;
}
export async function businessCandidates(
  channel: Channel,
  t: Thread,
  q: BusinessCandidateQuery,
  u: AuthenticatedUser,
  m: EntityManager,
) {
  access(channel, t, u);
  const ledgers = q.kind === 'ledger';
  const readLedgers = has(u, 'ledger:direct:list');
  if (ledgers && !readLedgers)
    chatFail('AUTH_FORBIDDEN', '无台账查看权限', 403);
  const owner = ledgers ? 'l.creator_id' : 'i.owner_id',
    primary = ledgers ? 'l' : 'i';
  const from = ledgers
    ? 'direct_ledgers l LEFT JOIN website_inquiries i ON i.id=l.website_inquiry_id'
    : 'website_inquiries i LEFT JOIN direct_ledgers l ON l.website_inquiry_id=i.id';
  const filters = [primary + ".business_unit='website'"];
  if (!ledgers) filters.push('i.deleted_at IS NULL');
  const params: unknown[] = [];
  if (!allOwners(u)) filters.push(owner + '=$' + params.push(u.id));
  if (q.keyword?.trim()) {
    const like =
      '$' +
      params.push('%' + q.keyword.trim().replace(/[\\%_]/g, '\\$&') + '%');
    const terms = ['i.code', 'i.customer_name', 'i.contact_info'];
    if (readLedgers) terms.push('l.order_no');
    filters.push(
      '(' + terms.map((f) => f + ' ILIKE ' + like).join(' OR ') + ')',
    );
  }
  const where = ' FROM ' + from + ' WHERE ' + filters.join(' AND ');
  const [count] = await m.query<{ total: number }[]>(
    'SELECT count(*)::int AS total' + where,
    params,
  );
  const threadParam = '$' + params.push(t.id);
  const inquiryParam = '$' + params.push(t.inquiryId);
  const rows = await m.query<Candidate[]>(
    `SELECT ${primary}.id,${owner} AS "ownerId",${userDisplayNameSql(owner, ledgers ? 'l.creator_name' : 'i.owner')} AS "ownerName",
    i.id AS "inquiryId",i.code AS "inquiryCode",i.customer_name AS "customerName",i.contact_info AS "contactInfo",i.start_date::text AS "startDate",i.pax,i.destinations,i.status AS "inquiryStatus",
    l.id AS "ledgerId",l.order_no AS "orderNo",l.itinerary,l.departure_date::text AS "departureDate",l.order_status AS "orderStatus",l.reviewed_at AS "reviewedAt",
    CASE WHEN l.id IS NULL THEN NULL WHEN l.operated THEN 'operated' WHEN l.loss AND l.reviewed_at IS NULL THEN 'pending_confirmation' ELSE 'pending_operation' END AS "workflowStatus",
    EXISTS(SELECT 1 FROM ${tables[channel]} c WHERE c.inquiry_id=i.id AND c.id<>${threadParam}) AS occupied,
    (SELECT id FROM direct_ledgers WHERE website_inquiry_id=${inquiryParam}) AS "existingLedgerId",
    (i.deleted_at IS NOT NULL) AS "unavailableInquiry", (l.id IS NOT NULL OR ${lockedInquiry}) AS "locksAssignment"` +
      where +
      ` ORDER BY ${primary}.created_at DESC,${primary}.id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, q.pageSize, (q.page - 1) * q.pageSize],
  );
  const list = rows.map(
    ({ occupied, existingLedgerId, unavailableInquiry, ...r }) => {
      let disabledReason: string | null = null;
      if (r.ownerId !== t.ownerId)
        disabledReason = '收客计调与会话负责人不一致';
      else if (unavailableInquiry || occupied)
        disabledReason = '询盘已删除或已关联本渠道的其他咨询';
      else if (t.inquiryId && r.inquiryId && t.inquiryId !== r.inquiryId)
        disabledReason = '会话已关联其他询盘';
      else if (ledgers && existingLedgerId && r.ledgerId !== existingLedgerId)
        disabledReason = '当前询盘已有其他台账';
      else if (ledgers && !r.inquiryId && !has(u, 'ledger:direct:update'))
        disabledReason = '无台账修改权限';
      if (!readLedgers)
        Object.assign(r, {
          ledgerId: null,
          orderNo: null,
          itinerary: null,
          departureDate: null,
          orderStatus: null,
          reviewedAt: null,
          workflowStatus: null,
        });
      return { ...r, disabledReason };
    },
  );
  return { list, total: count.total, page: q.page, pageSize: q.pageSize };
}

export async function linkBusiness(
  db: DataSource,
  channel: Channel,
  load: Load,
  input: LinkBusinessDto,
  u: AuthenticatedUser,
) {
  return db.transaction(async (m) => {
    // Same order as inquiry transfers: authorize, lock the target inquiry, then re-read the conversation.
    access(channel, await load(m, false), u);
    const reader = allOwners(u) ? null : u.id;
    const [i] = await m.query<{ id: string; code: string; owner_id: string }[]>(
      `SELECT id,code,owner_id FROM website_inquiries
    WHERE id=$1 AND business_unit='website' AND deleted_at IS NULL AND ($2::uuid IS NULL OR owner_id=$2) FOR UPDATE`,
      [input.inquiryId, reader],
    );
    if (!i) chatFail('NOT_FOUND', '询盘不存在或不可访问', 404);
    const readLedgers = has(u, 'ledger:direct:list');
    if (input.ledgerId && !readLedgers)
      chatFail('AUTH_FORBIDDEN', '无台账查看权限', 403);
    const ledgers = await m.query<
      { id: string; creator_id: string; website_inquiry_id: string | null }[]
    >(
      `SELECT id,creator_id,website_inquiry_id
    FROM direct_ledgers WHERE business_unit='website' AND (website_inquiry_id=$1 OR id=$2) AND ($3::uuid IS NULL OR creator_id=$3)
    ORDER BY id FOR UPDATE`,
      [i.id, input.ledgerId ?? null, reader],
    );
    const existing = ledgers.find((l) => l.website_inquiry_id === i.id);
    const selected = input.ledgerId
      ? ledgers.find((l) => l.id === input.ledgerId)
      : existing;
    if (input.ledgerId && !selected)
      chatFail('NOT_FOUND', '台账不存在或不可访问', 404);
    const t = await load(m, true);
    access(channel, t, u);
    if (
      i.owner_id !== t.ownerId ||
      (selected && selected.creator_id !== t.ownerId)
    )
      chatFail('CONFLICT', '收客计调与会话负责人不一致', 409);
    if (
      (t.inquiryId && t.inquiryId !== i.id) ||
      (selected?.website_inquiry_id && selected.website_inquiry_id !== i.id) ||
      (existing && selected?.id !== existing.id)
    )
      chatFail('CONFLICT', '会话、询盘或台账已有其他关联，请刷新', 409);
    if (existing && readLedgers && !input.ledgerId)
      chatFail('CONFLICT', '此询盘已有关联台账，请刷新并核对编号', 409);
    const updateLedger = !!selected && !selected.website_inquiry_id;
    if (updateLedger && !has(u, 'ledger:direct:update'))
      chatFail('AUTH_FORBIDDEN', '无台账修改权限', 403);
    const result = {
      inquiryId: i.id,
      ledgerId: readLedgers ? (selected?.id ?? null) : null,
    };
    if (t.inquiryId === i.id && !updateLedger)
      return { ...result, changed: false };
    if (t.version !== input.version)
      chatFail('CONFLICT', '会话已更新，请刷新', 409);
    const [other] = await m.query<unknown[]>(
      `SELECT id FROM ${tables[channel]} WHERE inquiry_id=$1 AND id<>$2`,
      [i.id, t.id],
    );
    if (other) chatFail('CONFLICT', '询盘已关联本渠道的其他咨询', 409);
    const [{ locked }] = await m.query<{ locked: boolean }[]>(
      `SELECT (${lockedInquiry}) AS locked FROM website_inquiries i WHERE i.id=$1`,
      [i.id],
    );
    const locks = !!selected || locked;
    if (locks && !input.confirmAssignmentLock)
      chatFail('CONFLICT', '关联后将锁定改派，请确认', 409);
    if (channel === 'whatsapp') {
      await m.query(
        `UPDATE whatsapp_conversations SET inquiry_id=$2,version=version+1,updated_at=now(),
      assignment_locked_at=CASE WHEN $3 THEN coalesce(assignment_locked_at,now()) ELSE assignment_locked_at END WHERE id=$1`,
        [t.id, i.id, locks],
      );
    } else {
      await m.query(
        `UPDATE mail_threads SET inquiry_id=$2,version=version+1,assignment_locked=assignment_locked OR $3 WHERE id=$1`,
        [t.id, i.id, locks],
      );
    }
    if (updateLedger)
      await m.query(
        'UPDATE direct_ledgers SET website_inquiry_id=$2,version=version+1,updated_at=now(),updated_by=$3 WHERE id=$1',
        [selected.id, i.id, u.id],
      );
    await m.query(
      `INSERT INTO website_logs(id,inquiry_id,action,target_id,actor_id,actor_name,detail,inquiry_code,operator_username,target_type,target_code,metadata)
    VALUES(gen_random_uuid(),$1,'inquiry_updated',$1,$2,$3,$4,$5,$6,'inquiry',$5,$7::jsonb)`,
      [
        i.id,
        u.id,
        u.nickname,
        (channel === 'mail' ? '邮件' : 'WhatsApp') + '会话补关联已有业务',
        i.code,
        u.username,
        JSON.stringify({
          channel,
          conversationId: t.id,
          inquiryId: i.id,
          ledgerId: selected?.id ?? null,
        }),
      ],
    );
    // A ledger attached from mail also changes the linked WhatsApp sidebar and its assignment lock.
    const [wa] = await m.query<{ id: string }[]>(
      'SELECT id FROM whatsapp_conversations WHERE inquiry_id=$1',
      [i.id],
    );
    if (wa && (channel === 'whatsapp' || updateLedger))
      await notifyWhatsappChange(m, {
        conversationId: wa.id,
        reason: 'inquiry',
      });
    return { ...result, changed: true };
  });
}
