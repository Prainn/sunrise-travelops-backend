import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { DataSource } from 'typeorm';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { BusinessException } from '../common/exceptions/business.exception';
import {
  mailDeliveryTables,
  NOTIFICATION_TYPES,
  NotificationType,
} from './notification-settings';

const statuses = [
  'pending',
  'sending',
  'sent',
  'failed',
  'unknown',
  'skipped',
  'cancelled',
] as const;
const modes = ['direct', 'digest'] as const;

export class NotificationRecordQuery extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: Object.keys(NOTIFICATION_TYPES) })
  @IsOptional()
  @IsIn(Object.keys(NOTIFICATION_TYPES))
  type?: NotificationType;
  @ApiPropertyOptional({ enum: statuses })
  @IsOptional()
  @IsIn(statuses)
  status?: (typeof statuses)[number];
  @ApiPropertyOptional({ enum: modes })
  @IsOptional()
  @IsIn(modes)
  mode?: (typeof modes)[number];
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(80)
  recipient?: string;
  @ApiPropertyOptional({ description: '台账编号、询盘号或会话 ID' })
  @MaxLength(100)
  declare keyword?: string;
  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @Matches(/^[1-9]\d{3}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  start?: string;
  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @Matches(/^[1-9]\d{3}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  end?: string;
}

export class NotificationRecord {
  @ApiProperty() id: string;
  @ApiProperty({ enum: Object.keys(NOTIFICATION_TYPES) })
  type: NotificationType;
  @ApiProperty() createdAt: string;
  @ApiProperty({ type: String, nullable: true }) sentAt: string | null;
  @ApiProperty({ type: String, nullable: true }) recipientName: string | null;
  @ApiProperty({ type: String, nullable: true }) username: string | null;
  @ApiProperty({ enum: statuses }) status: (typeof statuses)[number];
  @ApiProperty({ enum: modes }) mode: (typeof modes)[number];
  @ApiProperty() reference: string;
  @ApiProperty({ type: String, nullable: true }) errorCode: string | null;
}

// Keep each recipient's task, including the members of a digest. No message bodies or Open IDs.
const sources = `
  SELECT d.id,l.business_unit||'_ledger_'||d.kind AS type,d.created_at,d.sent_at,d.recipient_id,
    d.status,d.digest_at,d.digest_id,l.order_no AS reference,d.error_code
  FROM feishu_ledger_notifications d JOIN direct_ledgers l ON l.id=d.ledger_id
  UNION ALL
  SELECT d.id,'trip_card',d.created_at,d.sent_at,d.recipient_id,d.status,d.digest_at,d.digest_id,coalesce(c.manual_code,i.code),d.error_code
  FROM trip_card_deliveries d JOIN trip_card_reminders r ON r.id=d.reminder_id JOIN trip_cards c ON c.id=r.card_id LEFT JOIN website_inquiries i ON i.id=c.inquiry_id
  UNION ALL
  SELECT d.id,'inquiry_follow_up',d.created_at,d.sent_at,d.recipient_id,
    CASE WHEN d.delivery_unknown THEN 'unknown' ELSE d.status END,d.digest_at,d.digest_id,q.code,d.error_code
  FROM inquiry_follow_up_reminders d JOIN inquiries q ON q.id=d.inquiry_id
  UNION ALL
  SELECT coalesce(d.id,b.id),b.type,b.created_at,d.sent_at,d.recipient_id,
    coalesce(d.status,b.status),d.digest_at,d.digest_id,b.conversation_id::text,CASE WHEN d.id IS NULL THEN b.error_code ELSE d.error_code END
  FROM whatsapp_notification_batches b LEFT JOIN whatsapp_notification_deliveries d ON d.batch_id=b.id
  WHERE d.id IS NOT NULL OR b.status IN ('skipped','cancelled')
  UNION ALL
  SELECT d.id,w.type,coalesce(d.created_at,w.checked_at,w.due_at),d.sent_at,coalesce(d.recipient_id,d.owner_id),
    d.status,d.digest_at,d.digest_id,w.conversation_id::text,d.error_code
  FROM guest_reply_deliveries d JOIN guest_reply_waits w ON w.outbound_id=d.outbound_id
  ${Object.entries(mailDeliveryTables)
    .map(
      ([type, table]) => `
  UNION ALL
  SELECT id,'${type}',created_at,sent_at,recipient_id,status,digest_at,digest_id,thread_id::text,error_code
  FROM ${table}`,
    )
    .join('')}
`;

export async function notificationRecords(
  db: DataSource,
  query: NotificationRecordQuery,
) {
  if (query.start && query.end && query.start > query.end)
    throw new BusinessException({
      code: 'VALIDATION_ERROR',
      message: '开始日期不能晚于结束日期',
      status: 400,
    });
  const { page, pageSize } = query;
  const [result] = await db.query<
    { list: NotificationRecord[]; total: number }[]
  >(
    `
    WITH records AS (
      SELECT d.id,d.type,d.created_at AS "createdAt",d.sent_at AS "sentAt",
        u.nickname AS "recipientName",u.username,d.reference,
        CASE WHEN d.status='pending' AND g.status='sending' THEN 'sending'
             WHEN d.status='failed' AND (g.status='unknown' OR d.error_code='DELIVERY_OUTCOME_UNKNOWN') THEN 'unknown'
             ELSE d.status END AS status,
        CASE WHEN d.digest_id IS NOT NULL OR d.digest_at IS NOT NULL THEN 'digest' ELSE 'direct' END AS mode,
        CASE WHEN d.error_code ~ '^[A-Z][A-Z0-9_]{0,79}$' THEN d.error_code END AS "errorCode"
      FROM (${sources}) d LEFT JOIN users u ON u.id=d.recipient_id
      LEFT JOIN feishu_notification_digests g ON g.id=d.digest_id
      WHERE ($1::text IS NULL OR d.type=$1)
        AND ($2::date IS NULL OR d.created_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Shanghai'))
        AND ($3::date IS NULL OR d.created_at < (($3::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai'))
        AND ($4::text IS NULL OR strpos(lower(u.nickname),lower($4))>0 OR strpos(lower(u.username),lower($4))>0 OR strpos(lower(u.english_name),lower($4))>0)
        AND ($5::text IS NULL OR strpos(lower(d.reference),lower($5))>0)
    ), filtered AS (
      SELECT * FROM records WHERE ($6::text IS NULL OR status=$6) AND ($7::text IS NULL OR mode=$7)
    ), page_rows AS (
      SELECT * FROM filtered ORDER BY "createdAt" DESC,id DESC LIMIT $8 OFFSET $9
    )
    SELECT (SELECT count(*)::int FROM filtered) AS total,
      coalesce(json_agg(p ORDER BY "createdAt" DESC,id DESC),'[]') AS list FROM page_rows p
    `,
    [
      query.type,
      query.start,
      query.end,
      query.recipient?.trim() || null,
      query.keyword?.trim() || null,
      query.status,
      query.mode,
      pageSize,
      (page - 1) * pageSize,
    ],
  );
  return { ...result, page, pageSize };
}
