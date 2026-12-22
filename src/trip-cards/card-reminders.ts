import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager } from 'typeorm';
import { NotificationPoller } from '../notifications/notification-poller';
import { notificationPolicy } from '../notifications/notification-settings';
import { websiteNotificationRecipients } from '../notifications/website-notification-recipients';
import { FeishuService } from '../feishu/feishu.service';
import { directDeliveryFailure } from '../feishu/direct-delivery-failure';

export async function schedule(
  m: EntityManager,
  id: string,
  start: string | null,
  prepare = false,
) {
  if (prepare)
    await m.query(
      "INSERT INTO trip_card_reminders(card_id,stage,due_at) VALUES($1,'prepare',now())",
      [id],
    );
  else
    await m.query(
      "UPDATE trip_card_reminders SET cancelled=true WHERE card_id=$1 AND stage='departure' AND NOT cancelled",
      [id],
    );
  if (start)
    await m.query(
      `INSERT INTO trip_card_reminders(card_id,stage,due_at)
SELECT $1,'departure',($2::date-1+time '09:00') AT TIME ZONE 'Asia/Shanghai'
WHERE $2::date>(now() AT TIME ZONE 'Asia/Shanghai')::date ON CONFLICT(card_id,stage,due_at) DO UPDATE SET cancelled=false`,
      [id, start],
    );
}
interface Job {
  id: string;
  card_id: string;
  due_at: Date;
  stage: string;
  owner_id: string;
  operator_id: string | null;
  code: string;
  manual: boolean;
  start_date: string | null;
  published: boolean;
  eligible: boolean;
}
interface Delivery extends Job {
  recipient_id: string;
  open_id: string;
  attempts: number;
}
const source = `r.card_id,r.stage,r.due_at,o.owner_id,o.operator_id,o.code,c.inquiry_id IS NULL AS manual,c.start_date::text,c.version=c.published_version AS published,
NOT r.cancelled AND c.replaced_at IS NULL AND c.revoked_at IS NULL AND o.owner_id IS NOT NULL AND o.active AND
(r.stage='prepare' OR c.start_date>(now() AT TIME ZONE 'Asia/Shanghai')::date) AS eligible`;
const joins = `JOIN trip_cards c ON c.id=r.card_id LEFT JOIN trip_card_sources o ON o.card_id=c.id`;

@Injectable()
export class CardReminders implements OnModuleInit, OnModuleDestroy {
  private logger = new Logger(CardReminders.name);
  private poller = new NotificationPoller(
    15000,
    () => this.drain(),
    () => this.logger.error('行程卡片提醒处理失败'),
  );
  constructor(
    private db: DataSource,
    private feishu: FeishuService,
    private config: ConfigService,
  ) {}
  onModuleInit() {
    this.poller.start();
  }
  onModuleDestroy() {
    return this.poller.stop();
  }
  wake() {
    this.poller.request();
  }
  private async prepare(m: EntityManager) {
    const jobs = await m.query<Job[]>(
      `SELECT r.id,${source} FROM trip_card_reminders r ${joins} WHERE NOT r.cancelled AND r.checked_at IS NULL AND r.due_at<=now() ORDER BY r.due_at LIMIT 20 FOR UPDATE OF r SKIP LOCKED`,
    );
    for (const job of jobs) {
      const policy = await notificationPolicy(m, 'trip_card', job.due_at);
      for (const id of new Set([job.owner_id, job.operator_id])) {
        if (!id) continue;
        const [user] = await websiteNotificationRecipients(m, id, 'trip_card');
        const reason = !job.eligible
          ? 'CANCELLED'
          : !policy.enabled
            ? 'NOTIFICATION_DISABLED'
            : !this.feishu.configured
              ? 'FEISHU_NOT_CONFIGURED'
              : !user
                ? 'RECIPIENT_UNAVAILABLE'
                : null;
        await m.query(
          `INSERT INTO trip_card_deliveries(reminder_id,recipient_id,open_id,status,error_code,digest_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [
            job.id,
            id,
            user?.openId ?? null,
            reason ? 'skipped' : 'pending',
            reason,
            reason ? null : policy.resume,
          ],
        );
      }
      await m.query(
        'UPDATE trip_card_reminders SET checked_at=now() WHERE id=$1',
        [job.id],
      );
    }
    return jobs.length === 20;
  }
  private async claim(m: EntityManager) {
    const [d] = await m.query<
      Delivery[]
    >(`SELECT d.id,d.open_id,d.recipient_id,d.attempts+1 AS attempts,${source} FROM trip_card_deliveries d JOIN trip_card_reminders r ON r.id=d.reminder_id ${joins}
WHERE d.status='pending' AND d.digest_at IS NULL AND d.next_attempt_at<=now() ORDER BY d.created_at LIMIT 1 FOR UPDATE OF d SKIP LOCKED`);
    if (!d) return null;
    const policy = await notificationPolicy(m, 'trip_card', d.due_at);
    const users = await websiteNotificationRecipients(
      m,
      d.recipient_id,
      'trip_card',
    );
    if (
      !d.eligible ||
      ![d.owner_id, d.operator_id].includes(d.recipient_id) ||
      !users.some((u) => u.openId === d.open_id) ||
      !policy.enabled ||
      !this.feishu.configured
    ) {
      await m.query(
        "UPDATE trip_card_deliveries SET status='skipped',error_code='INELIGIBLE' WHERE id=$1",
        [d.id],
      );
      return false;
    }
    if (policy.resume) {
      await m.query(
        'UPDATE trip_card_deliveries SET digest_at=$2 WHERE id=$1',
        [d.id, policy.resume],
      );
      return false;
    }
    await m.query(
      "UPDATE trip_card_deliveries SET claimed_at=now(),attempts=attempts+1,status='sending' WHERE id=$1",
      [d.id],
    );
    return d;
  }
  async drain() {
    await this.db.query(
      "UPDATE trip_card_deliveries SET status='unknown',error_code='DELIVERY_OUTCOME_UNKNOWN' WHERE status='sending' AND claimed_at<now()-interval '2 minutes'",
    );
    const more = await this.db.transaction((m) => this.prepare(m));
    for (let n = 0; n < 20; n++) {
      const d = await this.db.transaction((m) => this.claim(m));
      if (d === null) return more;
      if (!d) continue;
      const task =
        d.stage === 'prepare'
          ? d.manual
            ? '已新建行程卡片，请补全卡片信息。'
            : '已确认采用行程，请补全行程卡片信息。'
          : d.published
            ? '明天出发，请核对最终安排和二维码交付情况。'
            : '明天出发，请补齐姓名、住宿、集合信息并发布卡片。';
      const text = [
        '独立站行程卡片提醒',
        d.code + ' · ' + (d.start_date || '待补日期'),
        task,
        (this.config.get<string>('FEISHU_WEB_BASE_URL') ?? '') +
          '/website-inquiries/trip-cards?cardId=' +
          d.card_id,
      ].join('\n');
      let messageId: string;
      try {
        ({ messageId } = await this.feishu.sendText(d.open_id, text, d.id));
      } catch (e) {
        const error = directDeliveryFailure(e, d.attempts);
        await this.db.query(
          "UPDATE trip_card_deliveries SET status=$2,error_code=$3,next_attempt_at=now()+$4*interval '1 second' WHERE id=$1",
          [d.id, error.status, error.errorCode, error.retryAfter],
        );
        continue;
      }
      await this.db.query(
        "UPDATE trip_card_deliveries SET status='sent',sent_at=now(),message_id=$2,error_code=NULL WHERE id=$1",
        [d.id, messageId],
      );
    }
    return true;
  }
}
