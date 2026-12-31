import { inboxSearchSql } from '../website/inbox-search';
import { blockThread, lockSender } from './mail-blacklist';
import { signatureCard } from './mail-signature';
import {
  BusinessCandidateQuery,
  LinkBusinessDto,
  businessCandidates,
  linkActions,
  linkBusiness,
} from '../website/inbox-business-links';
import { canCreateLinkedWebsiteLedger } from '../ledgers/ledger-access';
import {
  assertMailAssignable,
  mailAssignmentBlock,
  recordMailAssignment,
} from './mail.assignment';
import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { AuthenticatedUser } from '../auth/auth.types';
import { BusinessException } from '../common/exceptions/business.exception';
import { WebsiteService } from '../website/website.service';
import { AssignChatDto, CreateChatInquiryDto } from '../whatsapp/whatsapp.dto';
import { MediaStorage } from '../media/media.storage';
import { MediaConfig } from '../media/media.config';
import {
  readMailCustomerNotes,
  writeMailCustomerNotes,
} from './mail.customer-notes';
import { deleteLocalMail } from './mail.deletion';
import {
  DeleteLocalMailDto,
  BlockSenderDto,
  MailBlacklistQuery,
  MailCustomerNotesDto,
  MailListQuery,
  MailBodyQuery,
  SetMailArchiveDto,
} from './mail.dto';
import {
  orderMailReadingHistory,
  visibleReplyContent,
  StoredReadingMessage,
} from './mail-reading';
import { AliMailProvider } from './alimail.provider';
import { MailRuntime } from './mail-runtime.service';
import { canPreviewMailImage, renderMailImage } from './mail-image-preview';
import {
  MAILBOX,
  MailMessage,
  MailThread,
  mailManager,
  requireMail,
  mailFail,
} from './mail.types';

const columns = `t.id,t.mailbox,t.subject,t.customer_email AS "customerEmail",coalesce(t.manual_customer_name,t.customer_name) AS "customerName",t.last_at AS "lastAt",
 t.owner_id AS "ownerId",u.nickname AS "ownerName",t.inquiry_id AS "inquiryId",(SELECT s.id FROM mail_messages s WHERE s.id=t.source_message_id AND s.deleted_at IS NULL) AS "sourceMessageId",
 t.archived,t.assignment_locked AS "assignmentLocked",t.version,(SELECT count(*)::int FROM mail_messages m WHERE m.thread_id=t.id AND m.direction='inbound' AND m.deleted_at IS NULL AND NOT m.is_read) AS "unreadCount"`;
const threadFrom = 'FROM mail_threads t LEFT JOIN users u ON u.id=t.owner_id';
const currentBody = `CASE WHEN m.state IN ('received','sent') THEN coalesce(m.authored_body,m.body) ELSE m.body END`;
function visibleMessageSql(actor: string) {
  return `m.deleted_at IS NULL AND (m.state IN ('received','sent') OR m.actor_id=${actor})`;
}
const readableBody = `CASE WHEN m.authored_body IS NOT NULL AND EXISTS(
   SELECT 1 FROM mail_message_quotes q JOIN mail_hidden_quotes h ON h.thread_id=m.thread_id
     AND h.fingerprint=mail_quote_fingerprint(q.sender,q.sent_at_text,q.body) WHERE q.message_id=m.id)
      AND m.state IN ('received','sent') THEN m.authored_body ELSE m.body END`;
const messageFields = `m.id,m.thread_id AS "threadId",m.direction,m.state,m.subject,m.sender,m.recipients,m.cc,m.reply_to AS "replyTo",
 m.occurred_at AS "occurredAt",
 CASE WHEN m.state IN ('draft','failed') THEN m.reply_content END AS "replyContent",
 m.actor_id AS "actorId",m.original_id AS "originalId",m.signature,m.version,m.is_read AS "isRead",m.internet_id AS "internetId",m.refs,
 coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'fileName',a.file_name,'sizeBytes',a.size_bytes,'available',a.object_key IS NOT NULL OR a.vehicle_pdf_id IS NOT NULL) ORDER BY a.file_name,a.id)
 FROM mail_attachments a WHERE a.message_id=m.id AND a.removed_at IS NULL),'[]') AS attachments`;
export const messageColumns = `${messageFields}, ${readableBody} AS body`;

export function mailVersion(actual: number, expected: number) {
  if (actual !== expected)
    mailFail('CONFLICT', '资料已更新，请刷新后重试', 409);
}
@Injectable()
export class MailService {
  constructor(
    private readonly db: DataSource,
    private readonly website: WebsiteService,
    private readonly storage: MediaStorage,
    private readonly media: MediaConfig,
    private readonly provider: AliMailProvider,
    private readonly runtime: MailRuntime,
  ) {}
  private scope(user: AuthenticatedUser, params: unknown[]) {
    requireMail(user, 'mail:thread:list');
    const owner = '$' + params.push(user.id);
    // Keep unrelated Sent-folder imports hidden until an inbound message arrives.
    const visible = `EXISTS(SELECT 1 FROM mail_messages m WHERE m.thread_id=t.id
      AND (t.has_inbound OR m.actor_id IS NOT NULL) AND ${visibleMessageSql(owner)})`;
    if (mailManager(user)) return visible;
    // Explicit customer history follows the WhatsApp rule only once the older inquiry has formed a tour.
    return `${visible} AND (t.owner_id=${owner} OR (EXISTS(SELECT 1 FROM tours tour WHERE tour.source_module='website' AND tour.inquiry_id=t.inquiry_id)
       AND EXISTS(SELECT 1 FROM mail_threads current WHERE current.mailbox=t.mailbox AND current.customer_email=t.customer_email AND current.owner_id=${owner} AND current.id<>t.id
       AND (SELECT min(occurred_at) FROM mail_messages WHERE thread_id=current.id AND deleted_at IS NULL AND direction='inbound') > (SELECT min(occurred_at) FROM mail_messages WHERE thread_id=t.id AND deleted_at IS NULL AND direction='inbound'))))`;
  }
  async visibleCustomerMailIds(ids: string[], user: AuthenticatedUser) {
    const params: unknown[] = [ids];
    const scope = this.scope(user, params);
    const rows = await this.db.query<{ id: string }[]>(
      `SELECT m.id FROM mail_messages m JOIN mail_threads t ON t.id=m.thread_id WHERE m.id=ANY($1::uuid[]) AND m.deleted_at IS NULL AND ${scope}`,
      params,
    );
    return rows.map((row) => row.id);
  }
  async thread(
    id: string,
    user: AuthenticatedUser,
    m = this.db.manager,
    lock = false,
  ) {
    const params: unknown[] = [id],
      scope = this.scope(user, params);
    const [row] = await m.query<MailThread[]>(
      `SELECT ${columns} ${threadFrom} WHERE t.id=$1 AND ${scope}${lock ? ' FOR UPDATE OF t' : ''}`,
      params,
    );
    if (!row) mailFail('NOT_FOUND', '邮件会话不存在或不可访问', 404);
    return row;
  }
  writable(t: MailThread, user: AuthenticatedUser, permission: string) {
    requireMail(user, permission);
    if (t.ownerId !== user.id && !mailManager(user))
      mailFail('AUTH_FORBIDDEN', '历史邮件会话只读', 403);
  }
  private async sendOptions(user: AuthenticatedUser, m: EntityManager) {
    const { outboundEnabled, outboundAvailable } = await this.runtime.state(m);
    const [{ name }] = await m.query<{ name: string | null }[]>(
      'SELECT trim(english_name) AS name FROM users WHERE id=$1',
      [user.id],
    );
    return {
      signature: name ? signatureCard(name) : null,
      sendBlockedReason: !outboundAvailable
        ? 'not_configured'
        : outboundEnabled
          ? null
          : 'send_paused',
    };
  }
  async mailboxes(user: AuthenticatedUser) {
    return {
      ...(await this.mailboxAccess(user)),
      ...(await this.sendOptions(user, this.db.manager)),
    };
  }
  async mailboxAccess(user: AuthenticatedUser) {
    requireMail(user, 'mail:thread:list');
    const canSwitch = mailManager(user);
    if (!this.provider.enabled) return { mailboxes: [], canSwitch };
    // Sync registers folders before fetching messages. Include the initial account
    // even when the first sync cycle has not yet registered its folders.
    const registered = await this.db.query<{ mailbox: string }[]>(
      'SELECT DISTINCT mailbox FROM mail_sync WHERE mailbox <> $1 ORDER BY mailbox',
      [MAILBOX],
    );
    return {
      mailboxes: [MAILBOX, ...registered.map((row) => row.mailbox)],
      canSwitch,
    };
  }
  async unread(user: AuthenticatedUser) {
    requireMail(user, 'mail:thread:list');
    const manager = mailManager(user);
    const [result] = await this.db.query<{ unreadCount: number }[]>(
      `SELECT count(*)::int AS "unreadCount" FROM mail_messages m
       JOIN mail_threads t ON t.id=m.thread_id
       WHERE m.direction='inbound' AND m.deleted_at IS NULL AND NOT m.is_read AND t.has_inbound${manager ? '' : ' AND t.owner_id=$1'}`,
      manager ? [] : [user.id],
    );
    return result;
  }
  async list(query: MailListQuery, user: AuthenticatedUser) {
    const params: unknown[] = [];
    const filters = [this.scope(user, params)];
    filters.push(
      't.archived=$' + params.push(query.archiveStatus === 'archived'),
    );
    if (query.mailbox) filters.push('t.mailbox=$' + params.push(query.mailbox));
    if (query.view && query.view !== 'mine' && !mailManager(user))
      mailFail('AUTH_FORBIDDEN', '只有主管可查看此视图', 403);
    if (query.view === 'mine')
      filters.push('t.owner_id=$' + params.push(user.id));
    if (query.view === 'unassigned') filters.push('t.owner_id IS NULL');
    let snippet = '';
    if (query.keyword?.trim()) {
      const actor = '$' + params.push(user.id);
      // Never use the unsplit raw body to preview a hidden quote.
      const search = inboxSearchSql(
        params,
        query.keyword.trim(),
        [
          't.subject',
          'coalesce(t.manual_customer_name,t.customer_name)',
          't.customer_email',
          'u.nickname',
        ],
        `SELECT m.occurred_at,m.id AS sort_id,content.part,content.body
          FROM mail_messages m CROSS JOIN LATERAL (
            SELECT 0 AS part,${currentBody} AS body
            UNION ALL
            SELECT q.position::bigint+1,q.body FROM mail_visible_quotes q
            WHERE q.message_id=m.id AND m.state IN ('received','sent')
          ) content
          WHERE m.thread_id=t.id AND ${visibleMessageSql(actor)}`,
      );
      filters.push(search.filter);
      snippet = `,${search.snippet} AS "searchSnippet"`;
    }
    const where = threadFrom + ' WHERE ' + filters.join(' AND ');
    const [{ total }] = await this.db.query<{ total: number }[]>(
      'SELECT count(*)::int AS total ' + where,
      params,
    );
    const list = await this.db.query<MailThread[]>(
      `SELECT ${columns}${snippet} ${where} ORDER BY t.last_at DESC,t.id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, query.pageSize, (query.page - 1) * query.pageSize],
    );
    return { list, total, page: query.page, pageSize: query.pageSize };
  }
  async setArchived(
    id: string,
    input: SetMailArchiveDto,
    user: AuthenticatedUser,
  ) {
    return this.db.transaction(async (manager) => {
      const thread = await this.thread(id, user, manager, true);
      this.writable(thread, user, 'mail:thread:update');
      mailVersion(thread.version, input.version);
      if (thread.archived === input.archived)
        return { id, archived: thread.archived, version: thread.version };
      const [updated] = await manager.query<
        { id: string; archived: boolean; version: number }[]
      >(
        'WITH changed AS (UPDATE mail_threads SET archived=$2,version=version+1 WHERE id=$1 RETURNING id,archived,version) SELECT * FROM changed',
        [id, input.archived],
      );
      return updated;
    });
  }
  private checkBlacklist(user: AuthenticatedUser) {
    requireMail(user, 'mail:thread:list');
    requireMail(user, 'mail:message:delete');
  }
  async blacklist(q: MailBlacklistQuery, user: AuthenticatedUser) {
    this.checkBlacklist(user);
    const { page, pageSize, mailbox } = q;
    const [{ total }] = await this.db.query<{ total: number }[]>(
      'SELECT count(*)::int AS total FROM mail_sender_blocks WHERE mailbox=$1 AND released_at IS NULL',
      [mailbox],
    );
    const list = await this.db.query<
      { id: string; sender: string; blockedAt: Date }[]
    >(
      'SELECT id,sender,blocked_at AS "blockedAt" FROM mail_sender_blocks WHERE mailbox=$1 AND released_at IS NULL ORDER BY blocked_at DESC,id DESC LIMIT $2 OFFSET $3',
      [mailbox, pageSize, (page - 1) * pageSize],
    );
    return { list, total, page, pageSize };
  }
  async unblockSender(id: string, user: AuthenticatedUser) {
    this.checkBlacklist(user);
    return this.db.transaction(async (m) => {
      const [row] = await m.query<{ mailbox: string; sender: string }[]>(
        'SELECT mailbox,sender FROM mail_sender_blocks WHERE id=$1 AND released_at IS NULL',
        [id],
      );
      if (!row) mailFail('NOT_FOUND', '黑名单记录不存在', 404);
      await lockSender(m, row.mailbox, row.sender);
      const [, count] = await m.query<[unknown[], number]>(
        'UPDATE mail_sender_blocks SET released_at=clock_timestamp() WHERE id=$1 AND released_at IS NULL',
        [id],
      );
      if (!count) mailFail('NOT_FOUND', '黑名单记录不存在', 404);
      return { id };
    });
  }
  async blockSender(
    id: string,
    source: string,
    input: BlockSenderDto,
    user: AuthenticatedUser,
  ) {
    this.checkBlacklist(user);
    const sender = input.sender.trim().toLowerCase();
    return this.db.transaction(async (m) => {
      const { mailbox } = await this.thread(id, user, m);
      await lockSender(m, mailbox, sender);
      const t = await this.thread(id, user, m, true);
      this.writable(t, user, 'mail:message:delete');
      mailVersion(t.version, input.version);
      const message = await this.original(m, id, source);
      if (
        message.state !== 'received' ||
        message.sender.email.trim().toLowerCase() !== sender
      )
        mailFail('CONFLICT', '所选来信发件地址不匹配', 409);
      const own = await m.query<{ mailbox: string }[]>(
        'SELECT mailbox FROM mail_sync WHERE lower(mailbox)=$1 LIMIT 1',
        [sender],
      );
      if (sender === MAILBOX || sender === mailbox.toLowerCase() || own.length)
        mailFail('VALIDATION_ERROR', '不能拉黑本系统邮箱', 400);
      return blockThread(m, id, mailbox, sender);
    });
  }
  async deleteMessage(
    id: string,
    source: string,
    input: DeleteLocalMailDto,
    user: AuthenticatedUser,
  ) {
    requireMail(user, 'mail:message:delete');
    return this.db.transaction(async (manager) => {
      const thread = await this.thread(id, user, manager, true);
      this.writable(thread, user, 'mail:message:delete');
      mailVersion(thread.version, input.version);
      return deleteLocalMail(manager, id, source, user.id, input.quotePosition);
    });
  }
  async original(m: EntityManager, id: string, source: string) {
    const [msg] = await m.query<(MailMessage & { receivedAt: string })[]>(
      `SELECT ${messageColumns},
         to_char(m.occurred_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI') AS "receivedAt"
       FROM mail_messages m WHERE m.thread_id=$1 AND m.id=$2 AND m.deleted_at IS NULL AND m.direction='inbound'`,
      [id, source],
    );
    if (!msg) mailFail('NOT_FOUND', '所选来信不在此会话中', 404);
    return msg;
  }
  private async businessThread(
    id: string,
    user: AuthenticatedUser,
    m = this.db.manager,
    lock = false,
  ) {
    const thread = await this.thread(id, user, m, lock);
    const [delivered] = await m.query<{ id: string }[]>(
      "SELECT id FROM mail_messages WHERE thread_id=$1 AND deleted_at IS NULL AND state IN ('received','sent') LIMIT 1",
      [id],
    );
    if (!delivered) mailFail('CONFLICT', '草稿不能分配或关联业务', 409);
    return thread;
  }
  async businessCandidates(
    id: string,
    q: BusinessCandidateQuery,
    user: AuthenticatedUser,
  ) {
    return businessCandidates(
      'mail',
      await this.businessThread(id, user),
      q,
      user,
      this.db.manager,
    );
  }
  async linkBusiness(
    id: string,
    input: LinkBusinessDto,
    user: AuthenticatedUser,
  ) {
    return linkBusiness(
      this.db,
      'mail',
      (m, lock) => this.businessThread(id, user, m, lock),
      input,
      user,
    );
  }
  private async assignmentBlockedReason(
    thread: MailThread,
    user: AuthenticatedUser,
    manager: EntityManager,
  ) {
    if (!user.permissions.includes('mail:thread:assign')) return 'permission';
    const blocked = await mailAssignmentBlock(manager, thread);
    if (blocked) return blocked;
    return thread.inquiryId
      ? this.website.mailInquiryTransferBlock(thread.inquiryId, user, manager)
      : null;
  }

  async detail(id: string, user: AuthenticatedUser) {
    return this.db.transaction(async (m) => {
      const t = await this.thread(id, user, m);
      const canWrite = t.ownerId === user.id || mailManager(user);
      const messages = await m.query<StoredReadingMessage[]>(
        `SELECT ${messageFields},
          ${currentBody} AS body,
          CASE WHEN m.state IN ('received','sent') AND m.authored_body IS NOT NULL
               THEN m.authored_body <> (${readableBody}) ELSE false END AS "hasOriginal",
          CASE WHEN m.state='sent' THEN m.reply_content END AS "sentContent",
          CASE WHEN m.state IN ('received','sent') THEN m.authored_body END AS "authoredBody",
          to_char(m.occurred_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI') AS "occurredMinute",
          coalesce((SELECT jsonb_agg(jsonb_build_object('sourceMessageId',q.message_id,'position',q.position,
            'sender',q.sender,'sentAt',q.sent_at_text,'to',q.recipient_text,'cc',q.cc_text,'subject',q.subject,'body',q.body)
            ORDER BY q.position) FROM mail_visible_quotes q WHERE q.message_id=m.id AND m.state IN ('received','sent')), '[]') AS "quotedHistory"
          FROM mail_messages m WHERE m.thread_id=$1 AND ${visibleMessageSql('$2')}
       ORDER BY m.occurred_at,m.id`,
        [id, user.id],
      );
      const delivered = messages.some((msg) =>
        ['sent', 'received'].includes(msg.state),
      );
      const assignmentBlockedReason = delivered
        ? await this.assignmentBlockedReason(t, user, m)
        : 'permission';
      const assignments = mailManager(user)
        ? await m.query<
            {
              actor: string;
              owner: string;
              previousOwner: string | null;
              reason: string;
              at: Date;
            }[]
          >(
            `SELECT u.nickname AS actor,o.nickname AS owner,p.nickname AS "previousOwner",a.reason,a.created_at AS at FROM mail_assignments a
         JOIN users u ON u.id=a.actor_id JOIN users o ON o.id=a.owner_id LEFT JOIN users p ON p.id=a.previous_owner_id WHERE a.thread_id=$1 ORDER BY a.created_at DESC`,
            [id],
          )
        : [];
      const [ledger] =
        t.inquiryId && user.permissions.includes('ledger:direct:list')
          ? await m.query<{ id: string; orderNo: string }[]>(
              'SELECT id,order_no AS "orderNo" FROM direct_ledgers WHERE website_inquiry_id=$1',
              [t.inquiryId],
            )
          : [];
      return {
        ...t,
        messages: orderMailReadingHistory(messages),
        assignments,
        ledger: ledger ?? null,
        ...(delivered
          ? linkActions('mail', t, user, !!ledger)
          : { canLinkInquiry: false, canLinkLedger: false }),
        canArchive: canWrite && user.permissions.includes('mail:thread:update'),
        canUpdateCustomer:
          canWrite && user.permissions.includes('mail:thread:update'),
        canCreateLedger:
          !!t.inquiryId &&
          !ledger &&
          (await canCreateLinkedWebsiteLedger(m, user, t.ownerId)),
        ...(await this.sendOptions(user, m)),
        canReply: canWrite && user.permissions.includes('mail:message:send'),
        canDeleteMessage:
          canWrite && user.permissions.includes('mail:message:delete'),
        canAssign: assignmentBlockedReason === null,
        assignmentBlockedReason,
        canCreateInquiry:
          messages.some((msg) => msg.state === 'received') &&
          canWrite &&
          !!t.ownerId &&
          !t.inquiryId &&
          user.permissions.includes('mail:inquiry:create') &&
          user.permissions.includes('website:inquiry:create'),
      };
    });
  }
  async messageBody(
    id: string,
    source: string,
    query: MailBodyQuery,
    user: AuthenticatedUser,
  ) {
    const { part, quotePosition } = query;
    if ((part === 'quote') !== (quotePosition !== undefined))
      mailFail('VALIDATION_ERROR', '请核对历史引用位置', 400);
    return this.db.transaction('REPEATABLE READ', async (manager) => {
      await this.thread(id, user, manager);
      const visible = `m.thread_id=$1 AND m.id=$2 AND m.deleted_at IS NULL AND m.state IN ('received','sent')`;
      if (part === 'quote') {
        const [quote] = await manager.query<{ body: string }[]>(
          `SELECT q.body FROM mail_messages m JOIN mail_visible_quotes q ON q.message_id=m.id
           WHERE ${visible} AND q.position=$3`,
          [id, source, quotePosition],
        );
        if (!quote) mailFail('NOT_FOUND', '引用邮件不存在', 404);
        return { body: quote.body, replyContent: null };
      }
      const [row] = await manager.query<
        Pick<StoredReadingMessage, 'body' | 'authoredBody' | 'replyContent'>[]
      >(
        `SELECT ${part === 'original' ? readableBody : 'coalesce(m.authored_body,m.body)'} AS body,
           m.authored_body AS "authoredBody", CASE WHEN m.state='sent' AND $3 THEN m.reply_content END AS "replyContent"
         FROM mail_messages m WHERE ${visible}`,
        [id, source, part === 'current'],
      );
      if (!row) mailFail('NOT_FOUND', '邮件不存在或不可访问', 404);
      return {
        body: row.body,
        replyContent: visibleReplyContent(row.replyContent, row.authoredBody),
      };
    });
  }
  async customerNotes(id: string, source: string, user: AuthenticatedUser) {
    return this.db.transaction('REPEATABLE READ', async (manager) => {
      await this.thread(id, user, manager);
      return readMailCustomerNotes(manager, id, source);
    });
  }
  async saveCustomerNotes(
    id: string,
    source: string,
    input: MailCustomerNotesDto,
    user: AuthenticatedUser,
  ) {
    return this.db.transaction(async (manager) => {
      const thread = await this.thread(id, user, manager, true);
      this.writable(thread, user, 'mail:thread:update');
      mailVersion(thread.version, input.version);
      return writeMailCustomerNotes(manager, id, source, input);
    });
  }
  async markRead(id: string, messageIds: string[], user: AuthenticatedUser) {
    return this.db.transaction(async (m) => {
      const t = await this.thread(id, user, m, true);
      if (t.ownerId === user.id || mailManager(user))
        await m.query(
          "UPDATE mail_messages SET is_read=true WHERE thread_id=$1 AND id=ANY($2::uuid[]) AND direction='inbound' AND deleted_at IS NULL AND NOT is_read",
          [id, messageIds],
        );
      return { id };
    });
  }
  owners(user: AuthenticatedUser) {
    requireMail(user, 'mail:thread:assign');
    return this.website.owners(user, 'website');
  }
  async assign(id: string, input: AssignChatDto, user: AuthenticatedUser) {
    requireMail(user, 'mail:thread:assign');
    return this.db.transaction(async (m) => {
      const initial = await this.thread(id, user, m);
      const [owner] = await m.query<{ id: string }[]>(
        `SELECT u.id FROM users u WHERE u.id=$1 AND u.status='enabled' AND u.deleted_at IS NULL
       AND EXISTS(SELECT 1 FROM user_identities i JOIN identity_roles ir ON ir.identity_id=i.id JOIN roles r ON r.id=ir.role_id
       WHERE i.user_id=u.id AND i.scope='website' AND r.code='COORDINATOR' AND r.is_enabled=true) FOR SHARE OF u`,
        [input.ownerId],
      );
      if (!owner) mailFail('VALIDATION_ERROR', '请选择启用的独立站计调', 400);
      const [inq] = initial.inquiryId
        ? await m.query<{ version: number }[]>(
            'SELECT version FROM website_inquiries WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',
            [initial.inquiryId],
          )
        : [];
      const t = await this.businessThread(id, user, m, true);
      mailVersion(t.version, input.version);
      if (t.inquiryId !== initial.inquiryId)
        mailFail('CONFLICT', '会话关联已更新，请重试', 409);
      if (t.ownerId === owner.id)
        mailFail('VALIDATION_ERROR', '新负责人不能与当前负责人相同', 400);
      if (t.inquiryId && inq)
        await this.website.transfer(
          t.inquiryId,
          { version: inq.version, ownerId: owner.id, reason: input.reason },
          user,
          m,
        );
      else {
        await assertMailAssignable(m, t);
        await recordMailAssignment(
          m,
          id,
          t.ownerId,
          owner.id,
          input.reason,
          user.id,
        );
      }
      return this.thread(id, user, m);
    });
  }
  async createInquiry(
    id: string,
    source: string,
    input: CreateChatInquiryDto,
    user: AuthenticatedUser,
    assistant?: { manager: EntityManager; reportedSource: string },
  ) {
    const create = async (m: EntityManager) => {
      const t = await this.thread(id, user, m, true);
      this.writable(t, user, 'mail:inquiry:create');
      if (!user.permissions.includes('website:inquiry:create'))
        mailFail('AUTH_FORBIDDEN', '没有创建询盘权限', 403);
      const original = await this.original(m, id, source);
      if (t.inquiryId) return { inquiryId: t.inquiryId, created: false };
      mailVersion(t.version, input.version);
      if (!t.ownerId) mailFail('CONFLICT', '请先分配收客计调', 409);
      const created = await this.website.create(
        {
          ...input,
          businessUnit: 'website',
          ownerId: t.ownerId,
          status: 'new',
          lostReason: '',
          contactInfo: original.replyTo[0]?.email || original.sender.email,
          receivedAt: original.receivedAt,
          contactChannel: 'Email',
          acquisitionSource: assistant?.reportedSource ?? '',
          whatsappSourceId: '',
          websiteInquiryNo: '',
          landingPage: '',
        },
        user,
        m,
      );
      await m.query(
        `UPDATE mail_threads SET inquiry_id=$2,source_message_id=$3,
         manual_customer_name=nullif($4,''),version=version+1 WHERE id=$1`,
        [id, created.id, source, input.customerName.trim()],
      );
      return { inquiryId: created.id, created: true };
    };
    return assistant ? create(assistant.manager) : this.db.transaction(create);
  }
  private async attachment(
    id: string,
    file: string,
    user: AuthenticatedUser,
    allowOwnDraft: boolean,
  ) {
    await this.thread(id, user);
    const [row] = await this.db.query<
      {
        key: string | null;
        name: string;
        size: number;
        shared: boolean;
        outbound: boolean;
      }[]
    >(
      `SELECT coalesce(a.object_key,p.object_key) AS key,p.id IS NOT NULL AS shared,a.file_name AS name,a.size_bytes::float8 AS size,m.direction='outbound' AS outbound
       FROM mail_attachments a JOIN mail_messages m ON m.id=a.message_id
       LEFT JOIN mail_vehicle_pdfs p ON p.id=a.vehicle_pdf_id AND p.environment=$5
       WHERE m.thread_id=$1 AND m.deleted_at IS NULL AND a.id=$2 AND a.removed_at IS NULL
         AND (m.state IN ('received','sent') OR ($4 AND m.actor_id=$3))`,
      [
        id,
        file,
        user.id,
        allowOwnDraft,
        this.media.configuredEnvironment ?? null,
      ],
    );
    if (!row) mailFail('NOT_FOUND', '附件不存在或不可访问', 404);
    if (!row.key) mailFail('CONFLICT', '附件正在归档，请稍后再试', 409);
    return { ...row, key: row.key };
  }
  async reviewAttachment(id: string, file: string, user: AuthenticatedUser) {
    const { key, name, size, shared } = await this.attachment(
      id,
      file,
      user,
      false,
    );
    if (
      (!shared &&
        key !== `private/${this.media.environment}/email/${id}/${file}.bin`) ||
      size > 20 * 1024 * 1024
    )
      mailFail('CONFLICT', '附件暂不可读取', 409);
    const { url } = await this.storage.signDocument(key, 'download', name);
    return {
      name,
      bytes: Buffer.from(
        await new Response(
          await this.storage.openPrivateObject(key, url, size),
        ).arrayBuffer(),
      ),
    };
  }
  async visibleReviewThreads(
    inquiryId: string,
    user: AuthenticatedUser,
    m: EntityManager,
  ) {
    const params: unknown[] = [inquiryId];
    return m.query<{ id: string }[]>(
      `SELECT t.id FROM mail_threads t WHERE t.inquiry_id=$1 AND ${this.scope(user, params)} ORDER BY t.id`,
      params,
    );
  }
  async download(id: string, file: string, user: AuthenticatedUser) {
    const { key, name } = await this.attachment(id, file, user, true);
    return this.storage.signDocument(key, 'download', name);
  }
  async imagePreview(
    id: string,
    file: string,
    size: string,
    user: AuthenticatedUser,
  ) {
    if (size !== 'thumbnail' && size !== 'large')
      mailFail('VALIDATION_ERROR', '无效的预览尺寸', 400);
    const attachment = await this.attachment(id, file, user, false);
    if (!canPreviewMailImage(attachment.name, attachment.size))
      mailFail('VALIDATION_ERROR', '附件图片格式无效或无法预览', 400);

    const { key, name } = attachment;
    try {
      if (key !== `private/${this.media.environment}/email/${id}/${file}.bin`)
        mailFail('NOT_FOUND', '附件不存在或不可访问', 404);
      const { url } = await this.storage.signDocument(key, 'download', name);
      const body = await this.storage.openPrivateObject(
        key,
        url,
        attachment.size,
      );
      return await renderMailImage(
        body,
        attachment.size,
        size === 'large' ? 2560 : 320,
        attachment.outbound,
      );
    } catch (error) {
      if (error instanceof BusinessException) throw error;
      mailFail('CONFLICT', '附件暂时无法读取，请稍后再试', 409);
    }
  }
}
