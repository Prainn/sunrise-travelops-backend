import { uploadImages } from '../common/batch-upload';
import { inboxSearchSql } from '../website/inbox-search';
import {
  lockedVehicle,
  requireGallery,
  VehicleGallery,
} from '../media/vehicle-gallery';
import { SendVehicleDto } from './whatsapp.dto';
import {
  selectedVehiclePhoto,
  vehicleSnapshot,
  vehicleCarousel,
} from './whatsapp.vehicle';
import {
  BusinessCandidateQuery,
  LinkBusinessDto,
  businessCandidates,
  linkActions,
  linkBusiness,
} from '../website/inbox-business-links';
import { isHeadquartersBoss } from '../auth/account-access';
import { canCreateLinkedWebsiteLedger } from '../ledgers/ledger-access';
import { notifyWhatsappChange } from './whatsapp-changes';
import { unreadWhatsappMessageSql } from './whatsapp-unread';
import { MediaService } from '../media/media.service';
import { WhatsappDocuments } from '../media/media.whatsapp-documents';
import {
  cancelWhatsappNotifications,
  enqueueWhatsappAssignment,
} from './whatsapp-notifications';
import { effectiveAccountPermissions } from '../auth/identity-permissions';
import { LoginScope } from '../users/user-identity.entity';
import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { AuthenticatedUser } from '../auth/auth.types';
import { WebsiteService } from '../website/website.service';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import {
  outboundPaused,
  UpdateIntegrationRuntimeDto,
} from '../common/integration-runtime';
import { validateCustomerNotesLocations } from '../website/customer-notes';
import { WhatsappConfig } from './whatsapp.config';
import { WhatsappRuntime } from './whatsapp-runtime.service';
import { SendResult, WhatsappProvider } from './whatsapp.provider';
import {
  interaction,
  MessageAlias,
  presentMessages,
} from './whatsapp.presentation';
import {
  AssignChatDto,
  ChatListQuery,
  ChatStateDto,
  CreateChatInquiryDto,
  CustomerNotesDto,
  MessageListQuery,
  MessageSourceDto,
  SendTextDto,
  SendImageBatchDto,
  SendDocumentDto,
} from './whatsapp.dto';
import {
  ChatAccount,
  ChatMessage,
  Conversation,
  ConversationListItem,
  CustomerNotes,
  CUSTOMER_NOTES_COLUMNS,
  CONVERSATION_COLUMNS,
  CONVERSATION_FROM,
  MESSAGE_COLUMNS,
  messageTextSql,
} from './whatsapp.types';
import {
  assertWindow,
  chatAdmin,
  chatFail,
  chatAssignmentBlockedReason,
  chatManager,
  chatPermission,
  chatVersion,
  mutableChat,
  nextMessageStatus,
  sequence,
} from './whatsapp.policy';

type WorkerLoop = 'events' | 'outbound';
interface WorkerActivity {
  lastStartedAt: Date | null;
  lastCompletedAt: Date | null;
  lastErrorAt: Date | null;
  hasError: boolean;
}
type ReactionLookup = {
  account: ChatAccount;
  providerId: string;
  occurredAt: Date;
};
type EnqueueOptions = {
  vehicle?: VehicleGallery;
  retryOf?: string;
  reaction?: { targetMessageId: string; emoji: string };
  mediaAssetId?: string;
  documentId?: string;
  resolved?: ReactionLookup & { messageId: string | null };
  batchFingerprint?: string;
};

function unreadCountSql(conversationId: 'c.id' | '$1') {
  return `(SELECT count(*)::int FROM whatsapp_messages m
    WHERE m.conversation_id=${conversationId} AND ${unreadWhatsappMessageSql(conversationId)}
      AND NOT EXISTS (SELECT 1 FROM whatsapp_events e WHERE e.message_id=m.id AND e.kind='history_import' AND e.state='done'))`;
}

// Match the latest text on each bubble, including edits of imported messages.
function searchableMessages(conversationId: 'c.id' | '$1') {
  return `
    WITH edits AS (
      SELECT DISTINCT ON (coalesce(original.id,e.id)) coalesce(original.id,e.id) AS id,
        CASE WHEN jsonb_typeof(e.attachment#>'{edit,message,text,body}')='string'
          THEN e.attachment#>>'{edit,message,text,body}' END AS body
      FROM whatsapp_messages e
      LEFT JOIN whatsapp_messages original ON original.conversation_id=e.conversation_id
        AND (e.attachment#>>'{edit,original_message_id}' IN (original.id::text,original.provider_id)
          OR EXISTS (
            SELECT 1 FROM whatsapp_events h WHERE h.message_id=original.id
              AND h.kind='history_import' AND h.state='done'
              AND h.payload#>>'{record,UniqueMessageId}'=e.attachment#>>'{edit,original_message_id}'
          ))
      WHERE e.conversation_id=${conversationId} AND (e.kind='edit' OR e.attachment->>'type'='edit')
      ORDER BY coalesce(original.id,e.id),e.occurred_at DESC,e.seq DESC
    )
    SELECT m.id,m.occurred_at,m.seq AS sort_id,0 AS part,
      CASE WHEN edits.id IS NOT NULL THEN edits.body
           WHEN m.kind NOT IN ('reaction','edit') AND m.attachment->>'type' IS DISTINCT FROM 'edit'
           THEN ${messageTextSql('m')} END AS body
    FROM whatsapp_messages m LEFT JOIN edits ON edits.id=m.id
    WHERE m.conversation_id=${conversationId}`;
}

@Injectable()
export class WhatsappService {
  private workerStopped = false;
  private readonly workerActivity: Record<WorkerLoop, WorkerActivity> = {
    events: {
      lastStartedAt: null,
      lastCompletedAt: null,
      lastErrorAt: null,
      hasError: false,
    },
    outbound: {
      lastStartedAt: null,
      lastCompletedAt: null,
      lastErrorAt: null,
      hasError: false,
    },
  };
  recordWorkerActivity(
    loop: WorkerLoop,
    phase: 'started' | 'completed' | 'failed',
  ) {
    const activity = this.workerActivity[loop];
    if (phase === 'started') activity.lastStartedAt = new Date();
    else if (phase === 'completed') {
      activity.lastCompletedAt = new Date();
      activity.hasError = false;
    } else {
      activity.lastErrorAt = new Date();
      activity.hasError = true;
    }
  }
  stopWorker() {
    this.workerStopped = true;
  }
  private workerStatus(loop: WorkerLoop) {
    const activity = this.workerActivity[loop];
    const lastActivity = Math.max(
      activity.lastStartedAt?.getTime() ?? 0,
      activity.lastCompletedAt?.getTime() ?? 0,
      activity.lastErrorAt?.getTime() ?? 0,
    );
    let state:
      'disabled' | 'starting' | 'running' | 'stalled' | 'error' | 'stopped';
    if (!this.config.workerEnabled) state = 'disabled';
    else if (this.workerStopped) state = 'stopped';
    else if (!lastActivity) state = 'starting';
    else if (Date.now() - lastActivity > 60000) state = 'stalled';
    else state = activity.hasError ? 'error' : 'running';
    return {
      state,
      lastStartedAt: activity.lastStartedAt,
      lastCompletedAt: activity.lastCompletedAt,
      lastErrorAt: activity.lastErrorAt,
    };
  }
  constructor(
    private readonly db: DataSource,
    private readonly website: WebsiteService,
    private readonly config: WhatsappConfig,
    private readonly provider: WhatsappProvider,
    private readonly media: MediaService,
    private readonly documents: WhatsappDocuments,
    private readonly runtime: WhatsappRuntime,
  ) {}
  private scope(user: AuthenticatedUser, params: unknown[]) {
    chatPermission(user);
    if (chatManager(user)) return 'true';
    const p = params.push(user.id);
    return `(c.owner_id=$${p} OR (c.state='archived' AND EXISTS(SELECT 1 FROM whatsapp_conversations current WHERE current.contact_id=c.contact_id AND current.state<>'archived' AND current.owner_id=$${p})))`;
  }
  async visibleConversationIds(
    ids: string[],
    user: AuthenticatedUser,
  ): Promise<string[]> {
    const params: unknown[] = [ids];
    const scope = this.scope(user, params);
    if (!ids.length) return [];
    const rows = await this.db.query<{ id: string }[]>(
      `SELECT c.id FROM whatsapp_conversations c WHERE c.id=ANY($1::uuid[]) AND ${scope}`,
      params,
    );
    return rows.map((row) => row.id);
  }
  async conversation(
    id: string,
    user: AuthenticatedUser,
    manager = this.db.manager,
    lock = false,
  ) {
    const params: unknown[] = [id],
      scope = this.scope(user, params);
    const [row] = await manager.query<Conversation[]>(
      `SELECT ${CONVERSATION_COLUMNS} ${CONVERSATION_FROM} WHERE c.id=$1 AND ${scope}${lock ? ' FOR UPDATE OF c' : ''}`,
      params,
    );
    if (!row) chatFail('NOT_FOUND', '会话不存在或不可访问', 404);
    return row;
  }
  private async audit(
    manager: EntityManager,
    id: string,
    user: AuthenticatedUser,
    action: string,
    details: Record<string, unknown> = {},
  ) {
    await manager.query(
      'INSERT INTO whatsapp_actions(conversation_id,actor_id,action,details) VALUES($1,$2,$3,$4::jsonb)',
      [id, user.id, action, JSON.stringify(details)],
    );
  }
  private async related(manager: EntityManager, c: Conversation) {
    const tours = await manager.query<
      {
        id: string;
        tourNo: string;
        title: string;
        status: string;
        conversationId: string;
      }[]
    >(
      `SELECT t.id,t.tour_no AS "tourNo",coalesce(wi.title,nullif(t.itinerary_summary,''),dl.itinerary,'') AS title,t.status,h.id AS "conversationId"
      FROM whatsapp_conversations h JOIN tours t ON (t.source_module='website' AND t.inquiry_id=h.inquiry_id)
        OR t.direct_ledger_id IN (SELECT id FROM direct_ledgers WHERE website_inquiry_id=h.inquiry_id)
      LEFT JOIN website_itineraries wi ON wi.id=t.itinerary_id LEFT JOIN direct_ledgers dl ON dl.id=t.direct_ledger_id
      WHERE h.contact_id=$1 AND h.created_at<=(SELECT created_at FROM whatsapp_conversations WHERE id=$2) ORDER BY t.created_at DESC,t.id DESC`,
      [c.contactId, c.id],
    );
    const [current] = await manager.query<
      { id: string; ownerId: string | null }[]
    >(
      `SELECT id,owner_id AS "ownerId" FROM whatsapp_conversations WHERE contact_id=$1 AND state<>'archived'`,
      [c.contactId],
    );
    const [ledger] = c.inquiryId
      ? await manager.query<{ id: string; orderNo: string }[]>(
          `SELECT id,order_no AS "orderNo" FROM direct_ledgers WHERE website_inquiry_id=$1`,
          [c.inquiryId],
        )
      : [];
    return {
      tours,
      currentConversationId: current?.id ?? null,
      ledger: ledger ?? null,
    };
  }
  async businessCandidates(
    id: string,
    q: BusinessCandidateQuery,
    user: AuthenticatedUser,
  ) {
    return businessCandidates(
      'whatsapp',
      await this.conversation(id, user),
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
      'whatsapp',
      (m, lock) => this.conversation(id, user, m, lock),
      input,
      user,
    );
  }
  private replyAccess(
    c: Conversation,
    user: AuthenticatedUser,
    outboundEnabled: boolean,
  ) {
    const configuredSendBlock = this.config.sendBlockedReason(
      c.bsuid || c.phone || '',
    );
    const sendBlockedReason =
      configuredSendBlock ?? (outboundEnabled ? null : 'send_paused');
    const canReply =
      c.state === 'open' &&
      sendBlockedReason === null &&
      (chatManager(user) || c.ownerId === user.id) &&
      user.permissions.includes('whatsapp:message:send') &&
      !!c.lastInboundAt &&
      c.lastInboundAt.getTime() <= Date.now() &&
      Date.now() - c.lastInboundAt.getTime() < 86400000;
    return { canReply, sendBlockedReason };
  }

  async assertCanSuggest(id: string, user: AuthenticatedUser) {
    chatPermission(user, 'whatsapp:message:send');
    const c = await this.conversation(id, user);
    const { outboundEnabled } = await this.runtime.state();
    if (!this.replyAccess(c, user, outboundEnabled).canReply)
      chatFail('CONFLICT', '当前会话不能回复', 409);
  }

  async detail(id: string, user: AuthenticatedUser, keyword?: string) {
    const c = await this.conversation(id, user);
    const term = keyword?.trim();
    const [related, [{ unreadCount }], { outboundEnabled }, searchMatches] =
      await Promise.all([
        this.related(this.db.manager, c),
        this.db.query<{ unreadCount: number }[]>(
          `SELECT ${unreadCountSql('$1')} AS "unreadCount"`,
          [c.id],
        ),
        this.runtime.state(),
        term
          ? this.db.query<{ id: string; seq: string }[]>(
              `SELECT id,sort_id::text AS seq FROM (${searchableMessages('$1')}) hits
               WHERE strpos(lower(body),lower($2))>0
               ORDER BY occurred_at DESC,sort_id DESC`,
              [c.id, term],
            )
          : undefined,
      ]);
    const ownOrManager = chatManager(user) || c.ownerId === user.id;
    const formed = related.tours.some((t) => t.conversationId === c.id);
    const assignmentBlockedReason = chatAssignmentBlockedReason(
      user,
      c,
      !!related.ledger || formed,
    );
    const { canReply, sendBlockedReason } = this.replyAccess(
      c,
      user,
      outboundEnabled,
    );
    return {
      ...c,
      ...related,
      searchMatches,
      ledger: user.permissions.includes('ledger:direct:list')
        ? related.ledger
        : null,
      unreadCount,
      hasFormedTours: related.tours.length > 0,
      sendBlockedReason,
      replyWindowExpiresAt: c.lastInboundAt
        ? new Date(c.lastInboundAt.getTime() + 86400000).toISOString()
        : null,
      capabilities: {
        ...linkActions('whatsapp', c, user, !!related.ledger),
        canReply,
        canSendDocuments: canReply && this.documents.enabled,
        canAssign: assignmentBlockedReason === null,
        assignmentBlockedReason,
        canCreateLedger:
          c.state !== 'archived' &&
          !!c.inquiryId &&
          !related.ledger &&
          (await canCreateLinkedWebsiteLedger(
            this.db.manager,
            user,
            c.ownerId,
          )),
        canCreateInquiry:
          c.state !== 'archived' &&
          !!c.ownerId &&
          !c.inquiryId &&
          ownOrManager &&
          user.permissions.includes('whatsapp:inquiry:create') &&
          user.permissions.includes('website:inquiry:create'),
        canStartConsultation:
          c.state !== 'archived' &&
          formed &&
          ownOrManager &&
          user.permissions.includes('whatsapp:conversation:update'),
        canUpdateCustomer:
          c.state !== 'archived' &&
          ownOrManager &&
          user.permissions.includes('whatsapp:conversation:update'),
        canConfirmFailed:
          c.state !== 'archived' &&
          chatManager(user) &&
          user.permissions.includes('whatsapp:message:send'),
      },
    };
  }
  async summary(user: AuthenticatedUser) {
    const params: unknown[] = [];
    const scope = this.scope(user, params);
    const [counts] = await this.db.query<
      { unreadCount: number; unassignedCount: number }[]
    >(
      `WITH visible AS (
        SELECT c.id,c.owner_id,c.state FROM whatsapp_conversations c
        WHERE ${scope} AND c.state<>'archived'
      )
      SELECT (SELECT coalesce(sum(${unreadCountSql('c.id')}),0)::int FROM visible c) AS "unreadCount",
        (SELECT count(*)::int FROM visible WHERE owner_id IS NULL AND state='open') AS "unassignedCount"`,
      params,
    );
    return {
      unreadCount: counts.unreadCount,
      unassignedCount: chatManager(user) ? counts.unassignedCount : null,
    };
  }
  async list(query: ChatListQuery, user: AuthenticatedUser) {
    const params: unknown[] = [],
      where = [this.scope(user, params)];
    if (query.view === 'unassigned') {
      if (!chatManager(user))
        chatFail('AUTH_FORBIDDEN', '只有主管可查看待分配会话', 403);
      where.push('c.owner_id IS NULL');
    }
    if (query.view === 'mine')
      where.push(`c.owner_id=$${params.push(user.id)}`);
    if (query.state) where.push(`c.state=$${params.push(query.state)}`);
    else where.push("c.state<>'archived'");
    if (query.ownerId) where.push(`c.owner_id=$${params.push(query.ownerId)}`);
    if (query.accountId)
      where.push(`c.account_id=$${params.push(query.accountId)}`);
    let snippet = '';
    if (query.keyword?.trim()) {
      const handle = "('@'||p.username)";
      const search = inboxSearchSql(
        params,
        query.keyword.trim(),
        [
          'coalesce(p.manual_name,p.name)',
          handle,
          'p.phone',
          'p.bsuid',
          'u.nickname',
        ],
        searchableMessages('c.id'),
      );
      where.push(search.filter);
      // A manual contact name hides the username in the normal list title.
      snippet = `,coalesce(${search.snippet},
        CASE WHEN nullif(p.manual_name,'') IS NOT NULL AND ${search.contains(handle)}
          THEN ${handle} END) AS "searchSnippet"`;
    }
    const unread = unreadCountSql('c.id');
    if (query.unread)
      where.push(`${unread}${query.unread === 'true' ? '>0' : '=0'}`);
    const sql = where.join(' AND ');
    const [count] = await this.db.query<{ total: string }[]>(
      `SELECT count(*)::text total ${CONVERSATION_FROM} WHERE ${sql}`,
      params,
    );
    const list = await this.db.query<ConversationListItem[]>(
      `SELECT ${CONVERSATION_COLUMNS},${unread} AS "unreadCount",
      lm.text AS "lastMessageText",lm.media_type AS "lastMessageMediaType",lm.occurred_at AS "lastMessageAt"${snippet}
      ${CONVERSATION_FROM}
      LEFT JOIN LATERAL (
        SELECT occurred_at,
          CASE kind
            WHEN 'reaction' THEN coalesce(attachment->>'emoji','◌')
            WHEN 'edit' THEN attachment#>>'{edit,message,text,body}'
            WHEN 'document' THEN coalesce(attachment#>>'{document,fileName}',text)
            ELSE ${messageTextSql('m')}
          END AS text,
          CASE
            WHEN kind='image' THEN 'image'
            WHEN kind='document' AND lower(CASE WHEN source='system'
              THEN attachment#>>'{document,mimeType}' ELSE attachment->>'mimeType'
            END)='application/pdf' THEN 'pdf'
          END AS media_type
        FROM whatsapp_messages m WHERE conversation_id=c.id
        ORDER BY occurred_at DESC,seq DESC LIMIT 1
      ) lm ON true
      WHERE ${sql} ORDER BY lm.occurred_at DESC NULLS LAST,c.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, query.pageSize, (query.page - 1) * query.pageSize],
    );
    return {
      list,
      total: Number(count.total),
      page: query.page,
      pageSize: query.pageSize,
    };
  }
  async messages(id: string, query: MessageListQuery, user: AuthenticatedUser) {
    await this.conversation(id, user);
    const params: unknown[] = [id],
      clauses = ['m.conversation_id=$1'];
    if (query.beforeSeq && query.afterSeq)
      chatFail('VALIDATION_ERROR', '不能同时指定beforeSeq和afterSeq', 400);
    if (query.beforeSeq)
      clauses.push(`m.seq<$${params.push(sequence(query.beforeSeq))}::bigint`);
    if (query.afterSeq)
      clauses.push(`m.seq>$${params.push(sequence(query.afterSeq))}::bigint`);
    const [count] = await this.db.query<{ total: string }[]>(
      `SELECT count(*)::text total FROM whatsapp_messages m WHERE ${clauses.join(' AND ')}`,
      params,
    );
    const list = await this.db.query<ChatMessage[]>(
      `SELECT ${MESSAGE_COLUMNS},u.nickname AS "actorName" FROM whatsapp_messages m LEFT JOIN users u ON u.id=m.actor_id
      WHERE ${clauses.join(' AND ')} ORDER BY m.seq ${query.afterSeq ? 'ASC' : 'DESC'} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, query.pageSize, (query.page - 1) * query.pageSize],
    );
    await this.attachInboundReplies(id, list);
    await this.media.attach(list);
    await this.media.attachReplyThumbnails(list);
    return {
      list: await this.present(id, list),
      total: Number(count.total),
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  async textForAssistant(id: string, messageId?: string) {
    const rows = await this.db.query<ChatMessage[]>(
      `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m
      WHERE m.conversation_id=$1 AND m.kind='text' AND m.attachment->>'type' IS DISTINCT FROM 'edit'
      AND ($2::uuid IS NULL OR m.id=$2) AND btrim(m.text)<>''
      ORDER BY m.seq DESC LIMIT 20`,
      [id, messageId ?? null],
    );
    const list = await this.present(id, rows);
    return list
      .reverse()
      .filter((m) => !m.presentation.hidden && m.presentation.text.trim())
      .map((m) => ({ direction: m.direction, text: m.presentation.text }));
  }
  private async present(id: string, list: ChatMessage[]) {
    const pageIds = list.map((message) => message.id);
    const targets = list
      .map((message) => interaction(message)?.target)
      .filter((target): target is string => !!target);
    const aliases = list.length
      ? await this.db.query<MessageAlias[]>(
          `SELECT m.id,m.provider_id AS "providerId",e.payload->'record'->>'UniqueMessageId' AS "externalId"
       FROM whatsapp_messages m LEFT JOIN whatsapp_events e ON e.message_id=m.id AND e.kind='history_import' AND e.state='done'
       WHERE m.conversation_id=$1 AND (m.id=ANY($2::uuid[]) OR m.id::text=ANY($3::text[])
         OR m.provider_id=ANY($3::text[]) OR e.payload->'record'->>'UniqueMessageId'=ANY($3::text[]))`,
          [id, pageIds, targets],
        )
      : [];
    // Page events still resolve an off-page original; original bubbles only load their own changes.
    const pageAliases = new Set(
      aliases
        .filter((alias) => pageIds.includes(alias.id))
        .flatMap((alias) => [alias.id, alias.providerId, alias.externalId])
        .filter((value): value is string => !!value),
    );
    const changes = pageAliases.size
      ? await this.db.query<ChatMessage[]>(
          `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE conversation_id=$1 AND
       (kind IN ('reaction','edit') OR attachment->>'type'='edit') AND
       (CASE WHEN kind='edit' OR attachment->>'type'='edit' THEN attachment#>>'{edit,original_message_id}'
         ELSE coalesce(nullif(attachment->>'targetMessageId',''),nullif(attachment->>'messageCode',''),
           nullif(attachment->>'messageId',''),nullif(attachment->>'message_id','')) END)=ANY($2::text[])`,
          [id, [...pageAliases]],
        )
      : [];
    return presentMessages(list, aliases, changes);
  }
  private async attachInboundReplies(
    conversationId: string,
    list: ChatMessage[],
  ) {
    // Customer callbacks cannot supply their own quote or thumbnail.
    for (const message of list) {
      if (message.direction === 'inbound' && message.kind === 'reply')
        delete message.attachment?.replyTo;
    }
    const missing = list.filter(
      (message) => !message.attachment?.replyTo && !interaction(message),
    );
    if (!missing.length) return;
    // Old callbacks retain Context even when the original ingestion omitted it.
    // Resolve at read time so delayed originals work without replaying events.
    const replies = await this.db.query<
      {
        messageId: string;
        contextMessageId: string;
        target: ChatMessage | null;
        vehicle: VehicleGallery | null;
      }[]
    >(
      `SELECT m.id AS "messageId",ctx.id AS "contextMessageId",
        CASE WHEN target.id IS NOT NULL THEN jsonb_build_object(
          'id',target.id,'text',left(${messageTextSql('target')},280),'kind',target.kind,
          'direction',target.direction,'source',target.source) ELSE NULL END AS target,
        CASE WHEN m.kind='reply' AND m.direction='inbound'
          AND target.kind='carousel' AND target.source='system' AND target.direction='outbound'
          THEN target.attachment->'vehicle' END AS vehicle
       FROM whatsapp_messages m
       LEFT JOIN LATERAL (
         SELECT e.payload#>>'{Context,id}' AS id FROM whatsapp_events e
         WHERE e.message_id=m.id AND e.account_id=m.account_id AND e.kind='inbound' AND e.state='done'
           AND jsonb_typeof(e.payload#>'{Context,id}')='string'
           AND e.payload#>>'{Context,id}'<>''
         ORDER BY e.received_at,e.id LIMIT 1
       ) legacy ON true
       CROSS JOIN LATERAL (SELECT coalesce(nullif(m.attachment->>'contextMessageId',''),legacy.id) AS id) ctx
       LEFT JOIN whatsapp_messages target ON target.account_id=m.account_id
         AND target.conversation_id=m.conversation_id AND target.provider_id=ctx.id
         AND target.id<>m.id AND target.kind NOT IN ('reaction','edit','system')
       WHERE m.conversation_id=$1 AND m.id=ANY($2::uuid[]) AND ctx.id IS NOT NULL`,
      [conversationId, missing.map((message) => message.id)],
    );
    const byId = new Map(replies.map((reply) => [reply.messageId, reply]));
    for (const message of missing) {
      const reply = byId.get(message.id);
      if (!reply) continue;
      const vehiclePhoto = selectedVehiclePhoto(
        reply.vehicle,
        message.attachment?.payload,
      );
      message.attachment = {
        ...message.attachment,
        contextMessageId: reply.contextMessageId,
        ...(reply.target
          ? {
              replyToMessageId: reply.target.id,
              replyTo: vehiclePhoto
                ? { ...reply.target, vehiclePhoto }
                : reply.target,
            }
          : {}),
      };
    }
  }
  private async recordedCustomerNotes(
    c: Conversation,
    manager = this.db.manager,
  ) {
    const [notes] = await manager.query<CustomerNotes[]>(
      `SELECT ${CUSTOMER_NOTES_COLUMNS} FROM whatsapp_customer_notes WHERE conversation_id=$1`,
      [c.id],
    );
    if (notes) return notes;
    const [first] = await manager.query<{ text: string }[]>(
      "SELECT text FROM whatsapp_messages WHERE conversation_id=$1 AND direction='inbound' ORDER BY seq LIMIT 1",
      [c.id],
    );
    return {
      countryItemId: null,
      plannedDays: null,
      startDate: null,
      pax: null,
      contactInfo: c.phone || c.bsuid || '',
      destinations: [],
      requirements: first?.text ?? '',
      internalRemark: '',
      updatedAt: null,
    } satisfies CustomerNotes;
  }
  async customerNotes(id: string, user: AuthenticatedUser) {
    const c = await this.conversation(id, user);
    return {
      conversationId: id,
      version: c.version,
      customerName: c.name,
      title: c.title,
      ...(await this.recordedCustomerNotes(c)),
    };
  }
  private async lockCustomerConversation(
    id: string,
    user: AuthenticatedUser,
    manager: EntityManager,
  ) {
    const initial = await this.conversation(id, user, manager);
    // 入站处理先锁联系人再锁会话；人工改名及建询盘沿用相同顺序。
    await manager.query(
      'SELECT id FROM whatsapp_contacts WHERE id=$1 FOR UPDATE',
      [initial.contactId],
    );
    return this.conversation(id, user, manager, true);
  }
  private async saveCustomerName(
    c: Conversation,
    customerName: string,
    manager: EntityManager,
  ) {
    if (customerName === c.name) return;
    await manager.query(
      "UPDATE whatsapp_contacts SET manual_name=nullif($2,''),updated_at=now() WHERE id=$1",
      [c.contactId, customerName],
    );
  }
  async saveCustomerNotes(
    id: string,
    input: CustomerNotesDto,
    user: AuthenticatedUser,
  ) {
    chatPermission(user, 'whatsapp:conversation:update');
    return this.db.transaction(async (manager) => {
      const c = await this.lockCustomerConversation(id, user, manager);
      mutableChat(c);
      chatVersion(c, input.version);
      if (!chatManager(user) && c.ownerId !== user.id)
        chatFail('AUTH_FORBIDDEN', '只有当前负责人可修改客户资料', 403);
      await validateCustomerNotesLocations(manager, input);
      await this.saveCustomerName(c, input.customerName, manager);
      await manager.query(
        `INSERT INTO whatsapp_customer_notes(conversation_id,country_item_id,planned_days,start_date,pax,contact_info,destinations,requirements,internal_remark,updated_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT(conversation_id) DO UPDATE SET country_item_id=EXCLUDED.country_item_id,planned_days=EXCLUDED.planned_days,
         start_date=EXCLUDED.start_date,pax=EXCLUDED.pax,contact_info=EXCLUDED.contact_info,destinations=EXCLUDED.destinations,
         requirements=EXCLUDED.requirements,internal_remark=EXCLUDED.internal_remark,updated_by=EXCLUDED.updated_by,updated_at=now()`,
        [
          id,
          input.countryItemId,
          input.plannedDays,
          input.startDate,
          input.pax,
          input.contactInfo,
          input.destinations,
          input.requirements,
          input.internalRemark,
          user.id,
        ],
      );
      await manager.query(
        'UPDATE whatsapp_conversations SET version=version+1,updated_at=now() WHERE id=$1',
        [id],
      );
      await this.audit(manager, id, user, 'customer_notes_updated', {
        nameChanged: input.customerName !== c.name,
      });
      await notifyWhatsappChange(manager, {
        conversationId: id,
        reason: 'notes',
      });
      const saved = await this.conversation(id, user, manager);
      return {
        conversationId: id,
        version: saved.version,
        customerName: saved.name,
        title: saved.title,
        ...(await this.recordedCustomerNotes(saved, manager)),
      };
    });
  }
  async owners(user: AuthenticatedUser) {
    chatPermission(user, 'whatsapp:conversation:assign');
    if (!chatManager(user)) chatFail('AUTH_FORBIDDEN', '只有主管可分配', 403);
    return this.website.owners(user, 'website');
  }
  async assign(id: string, input: AssignChatDto, user: AuthenticatedUser) {
    chatPermission(user, 'whatsapp:conversation:assign');
    if (!chatManager(user)) chatFail('AUTH_FORBIDDEN', '只有主管可分配', 403);
    return this.db.transaction(async (manager) => {
      // All existing inquiry writers acquire inquiry before conversation.
      const initial = await this.conversation(id, user, manager);
      const [owner] = await manager.query<{ name: string }[]>(
        `SELECT u.nickname AS name FROM users u
        WHERE u.id=$1 AND u.status='enabled' AND u.deleted_at IS NULL AND EXISTS(SELECT 1 FROM user_identities i JOIN identity_roles ir ON ir.identity_id=i.id JOIN roles r ON r.id=ir.role_id
        WHERE i.user_id=u.id AND i.scope='website' AND r.code='COORDINATOR' AND r.is_enabled=true) FOR SHARE OF u`,
        [input.ownerId],
      );
      if (!owner) chatFail('VALIDATION_ERROR', '请选择启用的独立站计调', 400);
      const [inquiry] = initial.inquiryId
        ? await manager.query<{ version: number }[]>(
            'SELECT version FROM website_inquiries WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',
            [initial.inquiryId],
          )
        : [];
      const c = await this.conversation(id, user, manager, true);
      mutableChat(c);
      chatVersion(c, input.version);
      if (c.inquiryId !== initial.inquiryId)
        chatFail('CONFLICT', '会话关联已更新，请重试', 409);
      const related = await this.related(manager, c);
      if (
        c.assignmentLockedAt ||
        related.ledger ||
        related.tours.some((t) => t.conversationId === id)
      )
        chatFail('CONFLICT', '已生成台账或成团，不能改派', 409);
      if (c.ownerId === input.ownerId)
        chatFail('VALIDATION_ERROR', '新负责人不能与当前负责人相同', 400);
      if (c.inquiryId && inquiry) {
        await this.website.transfer(
          c.inquiryId,
          {
            version: inquiry.version,
            ownerId: input.ownerId,
            reason: input.reason,
          },
          user,
          manager,
        );
      } else {
        await manager.query(
          'UPDATE whatsapp_conversations SET owner_id=$2,version=version+1,updated_at=now() WHERE id=$1',
          [id, input.ownerId],
        );
      }
      if (!c.inquiryId) await enqueueWhatsappAssignment(manager, id, c.ownerId);
      await notifyWhatsappChange(manager, {
        conversationId: id,
        reason: 'assign',
      });
      await this.audit(manager, id, user, 'assigned', {
        previousOwnerId: c.ownerId,
        ownerId: input.ownerId,
        reason: input.reason,
      });
      return this.conversation(id, user, manager);
    });
  }
  async setState(id: string, input: ChatStateDto, user: AuthenticatedUser) {
    chatPermission(user, 'whatsapp:conversation:update');
    return this.db.transaction(async (manager) => {
      const c = await this.conversation(id, user, manager, true);
      mutableChat(c);
      chatVersion(c, input.version);
      await manager.query(
        'UPDATE whatsapp_conversations SET state=$2,version=version+1,updated_at=now() WHERE id=$1',
        [id, input.state],
      );
      if (input.state === 'closed') {
        await cancelWhatsappNotifications(manager, id, 'CONVERSATION_CLOSED');
        await manager.query(
          'DELETE FROM whatsapp_notification_windows WHERE conversation_id=$1',
          [id],
        );
      }
      await this.audit(manager, id, user, input.state);
      await notifyWhatsappChange(manager, {
        conversationId: id,
        reason: 'state',
      });
      return this.conversation(id, user, manager);
    });
  }
  async startConsultation(
    id: string,
    version: number,
    user: AuthenticatedUser,
  ) {
    chatPermission(user, 'whatsapp:conversation:update');
    return this.db.transaction(async (manager) => {
      const initial = await this.conversation(id, user, manager);
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
        [`whatsapp:${initial.accountId}`],
      );
      const c = await this.conversation(id, user, manager, true);
      mutableChat(c);
      chatVersion(c, version);
      const related = await this.related(manager, c);
      if (!related.tours.some((t) => t.conversationId === id))
        chatFail('CONFLICT', '当前会话尚无成团记录，请继续使用当前会话', 409);
      const [pending] = await manager.query<{ id: string }[]>(
        `SELECT id FROM whatsapp_messages WHERE conversation_id=$1 AND status IN ('queued','sending','unknown') LIMIT 1`,
        [id],
      );
      if (pending)
        chatFail(
          'CONFLICT',
          '当前会话存在待发送或结果未知的消息，请先核实',
          409,
        );
      await manager.query(
        `UPDATE whatsapp_conversations SET state='archived',archived_at=now(),version=version+1,updated_at=now() WHERE id=$1`,
        [id],
      );
      await cancelWhatsappNotifications(manager, id, 'CONVERSATION_ARCHIVED');
      const [created] = await manager.query<{ id: string }[]>(
        `INSERT INTO whatsapp_conversations(account_id,contact_id,previous_id) VALUES($1,$2,$3) RETURNING id`,
        [c.accountId, c.contactId, id],
      );
      await this.audit(manager, id, user, 'new_consultation', {
        conversationId: created.id,
      });
      await notifyWhatsappChange(manager, {
        conversationId: id,
        reason: 'consultation',
      });
      await notifyWhatsappChange(manager, {
        conversationId: created.id,
        reason: 'consultation',
      });
      // The new unassigned conversation is visible only to supervisors, even to its creator.
      return {
        id: created.id,
        previousId: id,
        state: 'open',
        ownerId: null,
        canView: chatManager(user),
      };
    });
  }
  async markRead(id: string, lastSeq: string, user: AuthenticatedUser) {
    sequence(lastSeq);
    return this.db.transaction(async (manager) => {
      await this.conversation(id, user, manager, true);
      if (lastSeq !== '0') {
        const [m] = await manager.query<{ id: string }[]>(
          'SELECT id FROM whatsapp_messages WHERE conversation_id=$1 AND seq=$2::bigint',
          [id, lastSeq],
        );
        if (!m) chatFail('VALIDATION_ERROR', '阅读位置不属于当前会话', 400);
      }
      const [previous] = await manager.query<{ lastSeq: string }[]>(
        'SELECT coalesce(max(last_seq),0)::text AS "lastSeq" FROM whatsapp_reads WHERE conversation_id=$1',
        [id],
      );
      // Keep reader records; every viewer uses the furthest read position in this conversation.
      await manager.query(
        `INSERT INTO whatsapp_reads(conversation_id,user_id,last_seq) VALUES($1,$2,$3::bigint)
        ON CONFLICT(conversation_id,user_id) DO UPDATE SET last_seq=greatest(whatsapp_reads.last_seq,EXCLUDED.last_seq),updated_at=now()`,
        [id, user.id, lastSeq],
      );
      const [row] = await manager.query<{ lastSeq: string }[]>(
        'SELECT coalesce(max(last_seq),0)::text AS "lastSeq" FROM whatsapp_reads WHERE conversation_id=$1',
        [id],
      );
      if (BigInt(row.lastSeq) > BigInt(previous.lastSeq))
        await notifyWhatsappChange(manager, {
          conversationId: id,
          reason: 'read',
        });
      return row;
    });
  }
  async intakeText(id: string, user: AuthenticatedUser, m: EntityManager) {
    chatPermission(user, 'whatsapp:conversation:list');
    const data = await this.prefill(id, user, m);
    if (data.ownerId !== user.id)
      chatFail('AUTH_FORBIDDEN', '只能从本人负责的会话新建询盘', 403);
    const messages = await m.query<{ body: string }[]>(
      `SELECT body FROM (${searchableMessages('$1')} AND m.direction='inbound') parts
       WHERE nullif(trim(body),'') IS NOT NULL ORDER BY sort_id DESC LIMIT 101`,
      [id],
    );
    return { notes: data.input, messages };
  }

  async prefill(id: string, user: AuthenticatedUser, m = this.db.manager) {
    chatPermission(user, 'whatsapp:inquiry:create');
    const c = await this.conversation(id, user, m);
    mutableChat(c);
    const notes = await this.recordedCustomerNotes(c, m);
    const [message] = await m.query<
      {
        text: string;
        occurredAt: Date;
        sourceReference: string | null;
        websiteInquiryNo: string | null;
        landingPage: string | null;
        acquisitionSource: string | null;
      }[]
    >(
      `SELECT m.text,m.occurred_at AS "occurredAt",s.source_reference AS "sourceReference",s.website_inquiry_no AS "websiteInquiryNo",s.landing_page AS "landingPage",s.acquisition_source AS "acquisitionSource"
      FROM whatsapp_messages m LEFT JOIN whatsapp_message_sources s ON s.message_id=m.id WHERE m.conversation_id=$1 AND m.direction='inbound' ORDER BY m.seq LIMIT 1`,
      [id],
    );
    const receivedAt = message?.occurredAt
      ? new Date(message.occurredAt.getTime() + 28800000)
          .toISOString()
          .slice(0, 16)
          .replace('T', ' ')
      : null;
    return {
      version: c.version,
      inquiryId: c.inquiryId,
      ownerId: c.ownerId,
      input: {
        customerName: c.name,
        contactInfo: notes.contactInfo,
        contactChannel: 'WhatsApp',
        receivedAt,
        requirements: notes.requirements,
        countryItemId: notes.countryItemId,
        plannedDays: notes.plannedDays,
        startDate: notes.startDate,
        pax: notes.pax,
        destinations: notes.destinations,
        internalRemark: notes.internalRemark,
        whatsappSourceId: message?.sourceReference ?? '',
        websiteInquiryNo: message?.websiteInquiryNo ?? '',
        landingPage: message?.landingPage ?? '',
        acquisitionSource: message?.acquisitionSource ?? '',
      },
      requiredFields: [
        'customerName',
        'countryItemId',
        'plannedDays',
        'requirements',
      ],
    };
  }
  async createInquiry(
    id: string,
    input: CreateChatInquiryDto,
    user: AuthenticatedUser,
    tx?: EntityManager,
  ) {
    chatPermission(user, 'whatsapp:inquiry:create');
    const create = async (manager: EntityManager) => {
      const c = await this.lockCustomerConversation(id, user, manager);
      mutableChat(c);
      if (c.inquiryId) return { inquiryId: c.inquiryId, created: false };
      chatVersion(c, input.version);
      if (!c.ownerId) chatFail('CONFLICT', '请先分配计调', 409);
      const [source] = await manager.query<
        {
          sourceReference: string;
          websiteInquiryNo: string;
          landingPage: string;
          acquisitionSource: string;
        }[]
      >(
        `SELECT s.source_reference AS "sourceReference",s.website_inquiry_no AS "websiteInquiryNo",s.landing_page AS "landingPage",s.acquisition_source AS "acquisitionSource"
         FROM whatsapp_messages m LEFT JOIN whatsapp_message_sources s ON s.message_id=m.id
         WHERE m.conversation_id=$1 AND m.direction='inbound' ORDER BY m.seq LIMIT 1`,
        [id],
      );
      const inquiry = await this.website.create(
        {
          ...input,
          businessUnit: 'website',
          ownerId: c.ownerId,
          status: 'new',
          lostReason: '',
          contactChannel: 'WhatsApp',
          whatsappSourceId: source?.sourceReference ?? '',
          websiteInquiryNo: source?.websiteInquiryNo ?? '',
          landingPage: source?.landingPage ?? '',
          acquisitionSource: source?.acquisitionSource ?? '',
        },
        user,
        manager,
      );
      await this.saveCustomerName(c, input.customerName, manager);
      await manager.query(
        'UPDATE whatsapp_conversations SET inquiry_id=$2,version=version+1,updated_at=now() WHERE id=$1',
        [id, inquiry.id],
      );
      await this.audit(manager, id, user, 'inquiry_created', {
        inquiryId: inquiry.id,
      });
      await notifyWhatsappChange(manager, {
        conversationId: id,
        reason: 'inquiry',
      });
      return { inquiryId: inquiry.id, created: true };
    };
    return tx ? create(tx) : this.db.transaction(create);
  }
  async enqueue(
    id: string,
    input: SendTextDto,
    user: AuthenticatedUser,
    retryOf?: string,
    reaction?: { targetMessageId: string; emoji: string },
    mediaAssetId?: string,
    documentId?: string,
  ) {
    chatPermission(user, 'whatsapp:message:send');
    const enqueueInTransaction = (resolved?: EnqueueOptions['resolved']) =>
      this.db.transaction(async (manager) => {
        const c = await this.conversation(id, user, manager, true);
        const result = await this.enqueueMessage(manager, c, input, user, {
          retryOf,
          reaction,
          mediaAssetId,
          documentId,
          resolved,
        });
        if (!('lookup' in result))
          await this.media.attachReplyThumbnails([result], manager);
        return result;
      });
    const result = await enqueueInTransaction();
    if (!('lookup' in result)) return result;
    // Slow provider lookup must not hold the conversation lock or a DB connection.
    const messageId = await this.provider.reactionTarget(
      result.lookup.account,
      result.lookup.providerId,
      result.lookup.occurredAt,
    );
    // Recheck scope, window, target and idempotency after the unlocked lookup.
    const queued = await enqueueInTransaction({ ...result.lookup, messageId });
    if ('lookup' in queued) chatFail('CONFLICT', '请稍后再试', 409);
    return queued;
  }
  async enqueueDocument(
    id: string,
    input: SendDocumentDto,
    user: AuthenticatedUser,
  ) {
    chatPermission(user, 'whatsapp:message:send');
    const documentId = input.documentId.toLowerCase();
    const clientRequestId = input.clientRequestId.toLowerCase();
    const text = input.textMessage && {
      ...input.textMessage,
      clientRequestId: input.textMessage.clientRequestId.toLowerCase(),
    };
    if (text?.clientRequestId === clientRequestId)
      chatFail('VALIDATION_ERROR', '文件和文字的请求编号不能相同', 400);
    const batchFingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          'document',
          documentId,
          clientRequestId,
          text?.clientRequestId ?? null,
          text?.text ?? null,
        ]),
      )
      .digest('hex');
    return this.db.transaction(async (manager) => {
      const c = await this.conversation(id, user, manager, true);
      const items = [
        { input: { clientRequestId, text: '' }, documentId },
        ...(text ? [{ input: text, documentId: undefined }] : []),
      ];
      const messages: ChatMessage[] = [];
      for (const item of items) {
        const queued = await this.enqueueMessage(manager, c, item.input, user, {
          documentId: item.documentId,
          batchFingerprint,
        });
        if ('lookup' in queued) chatFail('CONFLICT', '请稍后再试', 409);
        messages.push(queued);
      }
      return { messages };
    });
  }
  async enqueueVehicle(
    id: string,
    input: SendVehicleDto,
    user: AuthenticatedUser,
  ) {
    chatPermission(user, 'whatsapp:message:send');
    chatPermission(user, 'website:config:list');
    return this.db.transaction(async (manager) => {
      const c = await this.conversation(id, user, manager, true);
      const [existing] = await manager.query<ChatMessage[]>(
        `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE conversation_id=$1 AND client_request_id=$2`,
        [id, input.clientRequestId],
      );
      if (existing) {
        const original = vehicleSnapshot(existing);
        if (
          !original ||
          existing.retryOf ||
          existing.actorIdentityId !== user.identityId ||
          original.id !== input.vehicleId.toLowerCase() ||
          original.version !== input.version
        )
          chatFail('CONFLICT', '请求编号已被其他消息使用', 409);
        return existing;
      }
      requireGallery(this.media.config);
      const row = await lockedVehicle(
        manager,
        this.media.config,
        input.vehicleId,
        input.version,
      );
      if (row.status !== 'enabled' || row.photos.length < 2)
        chatFail('CONFLICT', '请选择至少有两张图片的启用车型', 409);
      const { name, version, photos } = row;
      return this.enqueueMessage(
        manager,
        c,
        { clientRequestId: input.clientRequestId, text: name },
        user,
        { vehicle: { id: row.id, name, version, photos } },
      );
    });
  }
  async enqueueImageBatch(
    id: string,
    input: SendImageBatchDto,
    user: AuthenticatedUser,
  ) {
    chatPermission(user, 'whatsapp:message:send');
    const images = input.images.map(({ clientRequestId, mediaAssetId }) => ({
      clientRequestId: clientRequestId.toLowerCase(),
      mediaAssetId: mediaAssetId.toLowerCase(),
    }));
    const text = input.textMessage && {
      clientRequestId: input.textMessage.clientRequestId.toLowerCase(),
      text: input.textMessage.text,
    };
    const replyToMessageId = input.replyToMessageId?.toLowerCase();
    const requestIds = images.map((image) => image.clientRequestId);
    if (text) requestIds.push(text.clientRequestId);
    if (
      new Set(requestIds).size !== requestIds.length ||
      new Set(images.map((image) => image.mediaAssetId)).size !== images.length
    )
      chatFail('VALIDATION_ERROR', '同一组的图片和请求编号不能重复', 400);

    // All message IDs identify the original ordered composition on replay.
    const batchFingerprint = createHash('sha256')
      .update(JSON.stringify([images, text ?? null, replyToMessageId ?? null]))
      .digest('hex');
    return this.db.transaction(async (manager) => {
      const c = await this.conversation(id, user, manager, true);
      const items: (SendTextDto & { mediaAssetId?: string })[] = images.map(
        (image, index) => ({
          ...image,
          text: '',
          replyToMessageId: index === 0 ? replyToMessageId : undefined,
        }),
      );
      if (text) items.push(text);
      const messages: ChatMessage[] = [];
      for (const { mediaAssetId, ...message } of items) {
        const queued = await this.enqueueMessage(manager, c, message, user, {
          mediaAssetId,
          batchFingerprint,
        });
        if ('lookup' in queued) chatFail('CONFLICT', '请稍后再试', 409);
        messages.push(queued);
      }
      await this.media.attachReplyThumbnails(messages, manager);
      return { messages };
    });
  }
  private async enqueueMessage(
    manager: EntityManager,
    c: Conversation,
    input: SendTextDto,
    user: AuthenticatedUser,
    {
      retryOf,
      vehicle,
      reaction,
      mediaAssetId,
      documentId,
      resolved,
      batchFingerprint,
    }: EnqueueOptions,
  ) {
    const id = c.id;
    const kind = vehicle
      ? 'carousel'
      : reaction
        ? 'reaction'
        : mediaAssetId
          ? 'image'
          : documentId
            ? 'document'
            : 'text';
    const [existing] = await manager.query<ChatMessage[]>(
      `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE conversation_id=$1 AND client_request_id=$2`,
      [id, input.clientRequestId],
    );
    if (existing) {
      if (
        existing.text !== input.text ||
        existing.kind !== kind ||
        (existing.attachment?.documentId ?? null) !== (documentId ?? null) ||
        (!!documentId && existing.actorIdentityId !== user.identityId) ||
        (existing.attachment?.mediaAssetId ?? null) !==
          (mediaAssetId ?? null) ||
        (existing.attachment?.targetMessageId ?? null) !==
          (reaction?.targetMessageId ?? null) ||
        (existing.attachment?.replyToMessageId ?? null) !==
          (input.replyToMessageId ?? null) ||
        (existing.attachment?.batchFingerprint ?? null) !==
          (batchFingerprint ?? null) ||
        existing.actorId !== user.id ||
        existing.retryOf !== (retryOf ?? null)
      )
        chatFail('CONFLICT', '请求编号已被其他消息使用', 409);
      return reaction
        ? presentMessages(
            [existing],
            [
              {
                id: reaction.targetMessageId,
                providerId: null,
                externalId: null,
              },
            ],
            [existing],
          )[0]
        : existing;
    }
    mutableChat(c);
    assertWindow(c.lastInboundAt);
    this.config.assertSend(c.bsuid || c.phone || '');
    if (!(await this.runtime.state(manager, true)).outboundEnabled)
      outboundPaused();
    if (c.state !== 'open') chatFail('CONFLICT', '请先重新打开会话', 409);
    if (retryOf) {
      const [old] = await manager.query<ChatMessage[]>(
        `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE id=$1 AND conversation_id=$2 FOR UPDATE`,
        [retryOf, id],
      );
      if (!old || old.source !== 'system' || old.status !== 'failed')
        chatFail('CONFLICT', '仅明确失败的系统消息可以重试', 409);
      const [retried] = await manager.query<{ id: string }[]>(
        'SELECT id FROM whatsapp_messages WHERE retry_of=$1',
        [retryOf],
      );
      if (retried)
        chatFail('CONFLICT', '该消息已经重试，请查看新的发送记录', 409);
    }
    let attachment: Record<string, unknown> | null = null;
    if (vehicle)
      attachment = {
        vehicle,
        vehicleAssetIds: vehicle.photos.map((p) => p.assetId),
      };
    if (documentId)
      attachment = {
        documentId,
        document: await this.documents.claim(
          documentId,
          id,
          user,
          manager,
          !!retryOf,
        ),
      };
    if (mediaAssetId)
      attachment = await this.media.sendingAsset(
        mediaAssetId,
        id,
        user,
        manager,
        !!retryOf,
      );
    if (input.replyToMessageId) {
      if (reaction)
        chatFail('VALIDATION_ERROR', '表情回应不能同时引用消息', 400);
      const [target] = await manager.query<ChatMessage[]>(
        `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE id=$1 AND conversation_id=$2`,
        [input.replyToMessageId, id],
      );
      if (!target) chatFail('NOT_FOUND', '消息不存在', 404);
      if (!target.providerId || interaction(target))
        chatFail('CONFLICT', '该消息暂不能引用回复', 409);
      const aliases = await manager.query<MessageAlias[]>(
        `SELECT m.id,m.provider_id AS "providerId",e.payload->'record'->>'UniqueMessageId' AS "externalId"
       FROM whatsapp_messages m LEFT JOIN whatsapp_events e ON e.message_id=m.id AND e.kind='history_import' AND e.state='done'
       WHERE m.id=$1`,
        [target.id],
      );
      const edits = await manager.query<ChatMessage[]>(
        `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE conversation_id=$1 AND (kind='edit' OR attachment->>'type'='edit')`,
        [id],
      );
      const shown = presentMessages([target], aliases, edits)[0];
      attachment = {
        ...attachment,
        replyToMessageId: target.id,
        contextMessageId: target.providerId,
        replyTo: {
          id: target.id,
          text: shown.presentation.text.slice(0, 280),
          kind: target.kind,
          direction: target.direction,
          source: target.source,
        },
      };
    }
    if (reaction) {
      const [target] = await manager.query<ChatMessage[]>(
        `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE id=$1 AND conversation_id=$2`,
        [reaction.targetMessageId, id],
      );
      if (!target) chatFail('NOT_FOUND', '消息不存在', 404);
      if (
        target.direction !== 'inbound' ||
        !target.providerId ||
        interaction(target)
      )
        chatFail('CONFLICT', '只能回应客户的原始消息', 409);
      const aliases = await manager.query<{ messageId: string }[]>(
        `SELECT payload->'record'->>'UniqueMessageId' AS "messageId" FROM whatsapp_events WHERE message_id=$1
       UNION ALL SELECT attachment->>'messageId' FROM whatsapp_messages WHERE kind='reaction' AND attachment->>'targetMessageId'=$1::text`,
        [target.id],
      );
      const known = aliases.find(
        (row) =>
          typeof row.messageId === 'string' &&
          /^wamid\.[A-Za-z0-9+/=_-]+$/.test(row.messageId),
      )?.messageId;
      const [account] = await manager.query<ChatAccount[]>(
        'SELECT id,space_id AS "spaceId",waba_id AS "wabaId",phone FROM whatsapp_accounts WHERE id=$1',
        [c.accountId],
      );
      let messageId =
        known ??
        (target.providerId.startsWith('wamid.') ? target.providerId : null);
      if (!messageId && !resolved) {
        return {
          lookup: {
            account,
            providerId: target.providerId,
            occurredAt: target.occurredAt,
          },
        };
      }
      if (!messageId && resolved) {
        if (
          resolved.account.id !== c.accountId ||
          resolved.providerId !== target.providerId
        )
          chatFail('CONFLICT', '原消息已更新，请刷新后重试', 409);
        messageId = resolved.messageId;
      }
      if (!messageId)
        chatFail('CONFLICT', '暂无法取得原消息的WhatsApp ID，请稍后再试', 409);
      attachment = { ...reaction, messageId };
    }
    if (batchFingerprint) attachment = { ...attachment, batchFingerprint };
    const messageId = randomUUID();
    await manager.query(
      `INSERT INTO whatsapp_messages(id,account_id,conversation_id,task_id,client_request_id,retry_of,direction,source,kind,text,status,actor_id,actor_identity_id,occurred_at,attachment,sender_permission_override)
    VALUES($1::uuid,$2,$3,$1::text,$4,$5,'outbound','system',$9,$6,'queued',$7,$8,now(),$10::jsonb,(SELECT (access_settings->>'whatsapp:message:send')::boolean FROM auth_account_sessions WHERE id=$11 AND identity_id=$8 AND version=$12))`,
      [
        messageId,
        c.accountId,
        id,
        input.clientRequestId,
        retryOf ?? null,
        input.text,
        user.id,
        user.identityId,
        kind,
        attachment ? JSON.stringify(attachment) : null,
        user.sessionId ?? null,
        user.sessionVersion ?? null,
      ],
    );
    await manager.query(
      'UPDATE whatsapp_conversations SET updated_at=now() WHERE id=$1',
      [id],
    );
    await this.audit(
      manager,
      id,
      user,
      retryOf ? 'message_retried' : 'message_queued',
      { messageId, retryOf: retryOf ?? null },
    );
    await notifyWhatsappChange(manager, {
      conversationId: id,
      reason: retryOf ? 'status' : 'message',
    });
    const [message] = await manager.query<ChatMessage[]>(
      `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE id=$1`,
      [messageId],
    );
    return reaction
      ? presentMessages(
          [message],
          [
            {
              id: reaction.targetMessageId,
              providerId: null,
              externalId: null,
            },
          ],
          [message],
        )[0]
      : message;
  }
  async retryMessage(
    id: string,
    messageId: string,
    clientRequestId: string,
    user: AuthenticatedUser,
  ) {
    await this.conversation(id, user);
    const [old] = await this.db.query<ChatMessage[]>(
      `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE id=$1 AND conversation_id=$2`,
      [messageId, id],
    );
    if (!old) chatFail('NOT_FOUND', '消息不存在', 404);
    if (old.kind === 'carousel') {
      chatPermission(user, 'whatsapp:message:send');
      chatPermission(user, 'website:config:list');
      const vehicle = vehicleSnapshot(old);
      if (!vehicle) chatFail('CONFLICT', '车型快照不可用', 409);
      return this.db.transaction(async (manager) => {
        const c = await this.conversation(id, user, manager, true);
        return this.enqueueMessage(
          manager,
          c,
          { clientRequestId, text: old.text },
          user,
          { vehicle, retryOf: messageId },
        );
      });
    }
    return this.enqueue(
      id,
      {
        clientRequestId,
        text: old.text,
        replyToMessageId:
          typeof old.attachment?.replyToMessageId === 'string'
            ? old.attachment.replyToMessageId
            : undefined,
      },
      user,
      messageId,
      old.kind === 'reaction'
        ? {
            targetMessageId:
              typeof old.attachment?.targetMessageId === 'string'
                ? old.attachment.targetMessageId
                : '',
            emoji: old.text,
          }
        : undefined,
      old.kind === 'image' && typeof old.attachment?.mediaAssetId === 'string'
        ? old.attachment.mediaAssetId
        : undefined,
      old.kind === 'document' && typeof old.attachment?.documentId === 'string'
        ? old.attachment.documentId
        : undefined,
    );
  }
  async uploadDocument(
    id: string,
    file: Express.Multer.File | undefined,
    user: AuthenticatedUser,
  ) {
    chatPermission(user, 'whatsapp:message:send');
    const c = await this.conversation(id, user);
    mutableChat(c);
    assertWindow(c.lastInboundAt);
    if (c.state !== 'open') chatFail('CONFLICT', '请先重新打开会话', 409);
    if (!file) chatFail('VALIDATION_ERROR', '请选择文件', 400);
    return this.documents.upload(file, user, id);
  }
  async documentDownload(
    id: string,
    messageId: string,
    user: AuthenticatedUser,
  ) {
    await this.conversation(id, user);
    return this.documents.download(id, messageId);
  }
  async documentPreview(
    id: string,
    messageId: string,
    user: AuthenticatedUser,
  ) {
    await this.conversation(id, user);
    return this.documents.preview(id, messageId);
  }
  async uploadImage(
    id: string,
    file: Express.Multer.File,
    user: AuthenticatedUser,
  ) {
    await this.checkImageUpload(id, user);
    return this.media.upload(file.buffer, file.originalname, user, id);
  }
  async uploadImages(
    id: string,
    files: Express.Multer.File[],
    user: AuthenticatedUser,
  ) {
    await this.checkImageUpload(id, user);
    return uploadImages(files, (file) =>
      this.media.upload(file.buffer, file.originalname, user, id),
    );
  }
  private async checkImageUpload(id: string, user: AuthenticatedUser) {
    chatPermission(user, 'whatsapp:message:send');
    const c = await this.conversation(id, user);
    mutableChat(c);
    assertWindow(c.lastInboundAt);
    if (c.state !== 'open') chatFail('CONFLICT', '请先重新打开会话', 409);
    // Draft upload does not send or bypass the environment's SEND_ENABLED switch.
  }
  async confirmFailed(id: string, messageId: string, user: AuthenticatedUser) {
    chatPermission(user, 'whatsapp:message:send');
    if (!chatManager(user))
      chatFail('AUTH_FORBIDDEN', '只有主管可确认消息未送达', 403);
    return this.db.transaction(async (manager) => {
      const initial = await this.conversation(id, user, manager);
      // 回执处理先取账号锁再锁消息；这里沿用相同顺序，避免与迟到回执互相覆盖。
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
        [`whatsapp:${initial.accountId}`],
      );
      const c = await this.conversation(id, user, manager, true);
      mutableChat(c);
      const [message] = await manager.query<
        { source: string; status: string; waited: boolean }[]
      >(
        `SELECT source,status,updated_at<=now()-interval '10 minutes' AS waited
         FROM whatsapp_messages WHERE id=$1 AND conversation_id=$2 FOR UPDATE`,
        [messageId, id],
      );
      if (!message) chatFail('NOT_FOUND', '消息不存在', 404);
      if (message.source !== 'system' || message.status !== 'unknown')
        chatFail('CONFLICT', '仅结果待核实的系统消息可确认未送达', 409);
      if (!message.waited)
        chatFail('CONFLICT', '请等待回执满10分钟后再确认未送达', 409);
      await manager.query(
        `UPDATE whatsapp_messages SET status='failed',error_code='MANUALLY_CONFIRMED_FAILED',updated_at=now() WHERE id=$1`,
        [messageId],
      );
      await manager.query(
        'UPDATE whatsapp_conversations SET updated_at=now() WHERE id=$1',
        [id],
      );
      await this.audit(manager, id, user, 'message_confirmed_failed', {
        messageId,
      });
      await notifyWhatsappChange(manager, {
        conversationId: id,
        reason: 'status',
      });
      return {
        id: messageId,
        status: 'failed',
        errorCode: 'MANUALLY_CONFIRMED_FAILED',
      };
    });
  }
  async dispatchOne() {
    const job = await this.db.transaction(async (manager) => {
      const interrupted = await manager.query<{ conversationId: string }[]>(
        `WITH changed AS (UPDATE whatsapp_messages SET status='unknown',error_code='SEND_INTERRUPTED',updated_at=now() WHERE status='sending' AND updated_at<now()-interval '2 minutes' RETURNING conversation_id)
         SELECT DISTINCT conversation_id AS "conversationId" FROM changed`,
      );
      for (const row of interrupted)
        await notifyWhatsappChange(manager, { ...row, reason: 'status' });
      if (!(await this.runtime.state(manager, true)).outboundEnabled)
        return null;
      const [m] = await manager.query<ChatMessage[]>(
        `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE m.status='queued' AND NOT EXISTS (
          SELECT 1 FROM whatsapp_messages earlier WHERE earlier.conversation_id=m.conversation_id
            AND earlier.status IN ('queued','sending') AND earlier.seq<m.seq
        ) ORDER BY m.seq LIMIT 1 FOR UPDATE OF m SKIP LOCKED`,
      );
      if (!m) return null;
      const [c] = await manager.query<Conversation[]>(
        `SELECT ${CONVERSATION_COLUMNS} ${CONVERSATION_FROM} WHERE c.id=$1`,
        [m.conversationId],
      );
      const [a] = await manager.query<ChatAccount[]>(
        `SELECT id,space_id AS "spaceId",waba_id AS "wabaId",phone FROM whatsapp_accounts WHERE id=$1`,
        [m.accountId],
      );
      try {
        mutableChat(c);
        assertWindow(c.lastInboundAt);
        this.config.assertSend(c.bsuid || c.phone || '');
        const configured = this.config.account();
        if (
          a.spaceId !== configured.spaceId ||
          a.phone !== configured.phone ||
          a.wabaId !== configured.wabaId
        )
          throw new Error('ACCOUNT_CHANGED');
        if (
          c.state !== 'open' ||
          !(await this.senderAllowed(manager, m, c.ownerId))
        )
          throw new Error('ACCESS_CHANGED');
      } catch {
        await manager.query(
          `UPDATE whatsapp_messages SET status='failed',error_code='SEND_PRECONDITION_CHANGED',updated_at=now() WHERE id=$1`,
          [m.id],
        );
        await notifyWhatsappChange(manager, {
          conversationId: m.conversationId,
          reason: 'status',
        });
        return { skip: true } as const;
      }
      await manager.query(
        `UPDATE whatsapp_messages SET status='sending',attempts=attempts+1,updated_at=now() WHERE id=$1`,
        [m.id],
      );
      await notifyWhatsappChange(manager, {
        conversationId: m.conversationId,
        reason: 'status',
      });
      return { skip: false, m, c, a } as const;
    });
    if (!job) return false;
    if (job.skip) return true;
    let document: { link: string; fileName: string } | undefined;
    if (job.m.kind === 'document') {
      try {
        document = await this.documents.createTransfer(job.m.id);
      } catch {
        /* The supplier has not been called; retry is safe. */
      }
    }
    const vehicle = vehicleSnapshot(job.m);
    const result: SendResult =
      job.m.kind === 'carousel' && !vehicle
        ? { status: 'failed', errorCode: 'VEHICLE_GALLERY_INVALID' }
        : job.m.kind === 'document' && !document
          ? { status: 'failed', errorCode: 'DOCUMENT_LINK_UNAVAILABLE' }
          : await this.provider.send(
              job.a,
              job.c.bsuid || job.c.phone || '',
              job.m.text,
              job.m.id,
              job.m.kind === 'reaction'
                ? {
                    messageId:
                      typeof job.m.attachment?.messageId === 'string'
                        ? job.m.attachment.messageId
                        : '',
                    emoji: job.m.text,
                  }
                : undefined,
              typeof job.m.attachment?.contextMessageId === 'string'
                ? job.m.attachment.contextMessageId
                : undefined,
              job.m.kind === 'image' &&
                typeof job.m.attachment?.mediaLink === 'string'
                ? { link: job.m.attachment.mediaLink, caption: job.m.text }
                : undefined,
              document,
              ...(vehicle ? ([vehicleCarousel(vehicle)] as const) : []),
            );
    await this.db.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
        [`whatsapp:${job.a.id}`],
      );
      const [current] = await manager.query<ChatMessage[]>(
        `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE id=$1 FOR UPDATE`,
        [job.m.id],
      );
      let changed = false;
      if (result.status === 'accepted') {
        changed = true;
        const [echo] = await manager.query<ChatMessage[]>(
          `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE account_id=$1 AND provider_id=$2 AND id<>$3 FOR UPDATE`,
          [job.a.id, result.providerId, job.m.id],
        );
        if (echo) {
          if (echo.source !== 'mobile') throw new Error('PROVIDER_ID_CONFLICT');
          await manager.query(
            'UPDATE whatsapp_events SET message_id=$1 WHERE message_id=$2',
            [current.id, echo.id],
          );
          await manager.query(
            'UPDATE whatsapp_message_sources SET message_id=$1 WHERE message_id=$2',
            [current.id, echo.id],
          );
          await manager.query('DELETE FROM whatsapp_messages WHERE id=$1', [
            echo.id,
          ]);
          await notifyWhatsappChange(manager, {
            conversationId: echo.conversationId,
            reason: 'message',
          });
        }
        await manager.query(
          `UPDATE whatsapp_messages SET provider_id=$2,status=$3,confirmed_sent_at=coalesce(confirmed_sent_at,$4::timestamptz),updated_at=now() WHERE id=$1`,
          [
            current.id,
            result.providerId,
            nextMessageStatus(current.status, echo?.status ?? 'accepted'),
            echo?.occurredAt ?? null,
          ],
        );
        await manager.query(
          `UPDATE whatsapp_events SET state='pending',available_at=now(),attempts=0 WHERE account_id=$1 AND error_code='STATUS_AWAITING_MESSAGE' AND (payload->>'MessageId'=$2 OR payload->>'TaskId'=$3)`,
          [job.a.id, result.providerId, current.id],
        );
      } else if (current.status === 'sending' || current.status === 'unknown') {
        changed = true;
        await manager.query(
          'UPDATE whatsapp_messages SET status=$2,error_code=$3,updated_at=now() WHERE id=$1',
          [current.id, result.status, result.errorCode],
        );
      }
      await manager.query(
        'UPDATE whatsapp_conversations SET updated_at=now() WHERE id=$1',
        [current.conversationId],
      );
      if (changed)
        await notifyWhatsappChange(manager, {
          conversationId: current.conversationId,
          reason: 'status',
        });
    });
    return true;
  }
  private async senderAllowed(
    manager: EntityManager,
    message: ChatMessage,
    ownerId: string | null,
  ) {
    const [actor] = await manager.query<
      {
        id: string;
        username: string;
        scope: LoginScope;
        roles: string[];
        senderOverride: boolean | null;
      }[]
    >(
      `SELECT u.id,u.username,i.scope,(SELECT sender_permission_override FROM whatsapp_messages WHERE id=$3) AS "senderOverride",array_agg(r.code) AS roles FROM users u JOIN user_identities i ON i.user_id=u.id
       JOIN identity_roles ir ON ir.identity_id=i.id JOIN roles r ON r.id=ir.role_id
       WHERE u.id=$1 AND i.id=$2 AND u.status='enabled' AND u.deleted_at IS NULL AND r.is_enabled=true GROUP BY u.id,i.scope`,
      [message.actorId, message.actorIdentityId, message.id],
    );
    if (!actor) return false;
    if (actor.senderOverride === false) return false;
    if (actor.senderOverride && isHeadquartersBoss(actor)) return true;
    const grants = effectiveAccountPermissions(
      actor.scope,
      actor.roles,
      null,
      actor.username,
    );
    return (
      grants.includes('whatsapp:message:send') &&
      (actor.id === ownerId ||
        actor.roles.includes('BUSINESS_MANAGER') ||
        chatAdmin(actor))
    );
  }
  async source(accountId: string, providerId: string, input: MessageSourceDto) {
    return this.db.transaction(async (manager) => {
      const [m] = await manager.query<ChatMessage[]>(
        `SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages m WHERE account_id=$1 AND provider_id=$2 AND direction='inbound' FOR UPDATE`,
        [accountId, providerId],
      );
      if (!m) chatFail('NOT_FOUND', '入站消息尚未入库，请稍后重试', 404);
      const [existing] = await manager.query<{ sourceReference: string }[]>(
        `SELECT source_reference AS "sourceReference" FROM whatsapp_message_sources WHERE message_id=$1`,
        [m.id],
      );
      if (existing) {
        if (existing.sourceReference !== input.sourceReference)
          chatFail('CONFLICT', '消息已关联其他来源', 409);
        return { messageId: m.id };
      }
      const inserted = await manager.query<{ message_id: string }[]>(
        `INSERT INTO whatsapp_message_sources(message_id,source_reference,website_inquiry_no,landing_page,acquisition_source) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING message_id`,
        [
          m.id,
          input.sourceReference,
          input.websiteInquiryNo,
          input.landingPage,
          input.acquisitionSource,
        ],
      );
      if (!inserted.length) chatFail('CONFLICT', '来源已关联其他消息', 409);
      return { messageId: m.id };
    });
  }
  private integrationPermission(
    user: AuthenticatedUser,
    permission = 'whatsapp:integration:manage',
  ) {
    chatPermission(user, permission);
    if (user.scope !== 'headquarters')
      chatFail('AUTH_FORBIDDEN', '仅管理员可查看接入状态', 403);
  }
  async integration(user: AuthenticatedUser) {
    this.integrationPermission(user, 'whatsapp:integration:list');
    const runtime = await this.runtime.state();
    const [summary] = await this.db.query<
      Record<string, unknown>[]
    >(`SELECT max(received_at) AS "lastReceivedAt",max(processed_at) AS "lastProcessedAt",
      count(*) FILTER(WHERE state='pending')::int AS pending,count(*) FILTER(WHERE state='failed')::int AS failed FROM whatsapp_events`);
    const [outbound] = await this.db.query<
      {
        queued: number;
        sending: number;
        unknown: number;
        failed: number;
        oldestPendingAt: Date | null;
      }[]
    >(`SELECT count(*) FILTER(WHERE status='queued')::int AS queued,
      count(*) FILTER(WHERE status='sending')::int AS sending,
      count(*) FILTER(WHERE status='unknown')::int AS unknown,
      count(*) FILTER(WHERE status='failed')::int AS failed,
      min(created_at) FILTER(WHERE status IN ('queued','sending','unknown')) AS "oldestPendingAt"
      FROM whatsapp_messages WHERE direction='outbound' AND source='system' AND status IN ('queued','sending','unknown','failed')`);
    return {
      enabled: this.config.enabled,
      workerEnabled: this.config.workerEnabled,
      receiveMode: this.config.mode,
      sendEnabled: runtime.outboundEnabled,
      runtime,
      worker: {
        scope: 'current_process' as const,
        events: this.workerStatus('events'),
        outbound: this.workerStatus('outbound'),
      },
      outbound,
      ...summary,
    };
  }
  updateRuntime(input: UpdateIntegrationRuntimeDto, user: AuthenticatedUser) {
    this.integrationPermission(user);
    return this.runtime.update(input);
  }
  async failedEvents(query: PaginationQueryDto, user: AuthenticatedUser) {
    this.integrationPermission(user, 'whatsapp:integration:list');
    const [count] = await this.db.query<{ total: string }[]>(
      `SELECT count(*)::text total FROM whatsapp_events WHERE state='failed'`,
    );
    const list = await this.db.query<Record<string, unknown>[]>(
      `SELECT id,kind,attempts,error_code AS "errorCode",received_at AS "receivedAt" FROM whatsapp_events WHERE state='failed' ORDER BY received_at DESC,id LIMIT $1 OFFSET $2`,
      [query.pageSize, (query.page - 1) * query.pageSize],
    );
    return {
      list,
      total: Number(count.total),
      page: query.page,
      pageSize: query.pageSize,
    };
  }
  async retryEvent(id: string, user: AuthenticatedUser) {
    this.integrationPermission(user);
    const rows = await this.db.query<{ id: string }[]>(
      `UPDATE whatsapp_events SET state='pending',attempts=0,available_at=now() WHERE id=$1 AND state='failed' RETURNING id`,
      [id],
    );
    if (!rows.length) chatFail('CONFLICT', '事件不存在或不处于失败状态', 409);
    return { id };
  }
  async actions(
    id: string,
    query: PaginationQueryDto,
    user: AuthenticatedUser,
  ) {
    if (!chatManager(user))
      chatFail('AUTH_FORBIDDEN', '没有查看会话分配记录权限', 403);
    await this.conversation(id, user);
    const [count] = await this.db.query<{ total: string }[]>(
      'SELECT count(*)::text total FROM whatsapp_actions WHERE conversation_id=$1',
      [id],
    );
    const list = await this.db.query<Record<string, unknown>[]>(
      'SELECT id,actor_id AS "actorId",action,details,created_at AS "createdAt" FROM whatsapp_actions WHERE conversation_id=$1 ORDER BY created_at DESC,id LIMIT $2 OFFSET $3',
      [id, query.pageSize, (query.page - 1) * query.pageSize],
    );
    return {
      list,
      total: Number(count.total),
      page: query.page,
      pageSize: query.pageSize,
    };
  }
}
