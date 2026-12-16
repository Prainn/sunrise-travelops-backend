import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { directDeliveryFailure } from '../feishu/direct-delivery-failure';
import { FeishuService } from '../feishu/feishu.service';
import { formatGuestReplyReminder } from '../feishu/guest-reply-reminder';
import {
  GuestReplyType,
  guestWaits,
  rerouteGuestWait,
  routeGuestWait,
} from './guest-reply-waits';
import { NotificationPoller } from './notification-poller';
import { notificationPolicy } from './notification-settings';
import { websiteNotificationRecipients } from './website-notification-recipients';

const batchSize = 20;
interface Candidate {
  outbound_id: string;
  type: GuestReplyType;
  sent_at: Date;
}
interface Delivery extends Candidate {
  id: string;
  open_id: string;
  owner_id: string | null;
  attempts: number;
}

@Injectable()
export class GuestReplyRemindersService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(GuestReplyRemindersService.name);
  private readonly poller = new NotificationPoller(
    300000,
    () => this.drain(),
    () => this.logger.error('Guest reply reminder worker failed'),
  );
  constructor(
    private readonly db: DataSource,
    private readonly feishu: FeishuService,
  ) {}
  onModuleInit() {
    this.poller.start();
  }
  async onModuleDestroy() {
    await this.poller.stop();
  }

  private async prepare(manager: EntityManager) {
    const candidates = await manager.query<Candidate[]>(
      `SELECT outbound_id,type,sent_at FROM guest_reply_waits WHERE checked_at IS NULL AND due_at<now()
       ORDER BY due_at,outbound_id LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    if (!candidates.length) return false;
    const waits = await guestWaits(
      manager,
      candidates.map((c) => c.outbound_id),
    );
    const byId = new Map(waits.map((w) => [w.outbound_id, w]));
    for (const c of candidates) {
      const wait = byId.get(c.outbound_id);
      let reason = wait ? wait.reason : 'SOURCE_MISSING';
      if (wait && !reason) {
        const policy = await notificationPolicy(manager, c.type, c.sent_at);
        if (!policy.enabled) reason = 'NOTIFICATION_DISABLED';
        else if (!this.feishu.configured) reason = 'FEISHU_NOT_CONFIGURED';
        else reason = await routeGuestWait(manager, wait, policy.resume);
      }
      await manager.query(
        'UPDATE guest_reply_waits SET checked_at=now(),error_code=$2 WHERE outbound_id=$1',
        [c.outbound_id, reason],
      );
    }
    return candidates.length === batchSize;
  }

  private async claim(manager: EntityManager) {
    const [job] = await manager.query<Delivery[]>(
      `SELECT d.id,d.open_id,d.owner_id,d.attempts,d.outbound_id,w.type,w.sent_at
       FROM guest_reply_deliveries d JOIN guest_reply_waits w USING(outbound_id)
       JOIN feishu_notification_settings s ON s.type=w.type
       WHERE d.status='pending' AND d.digest_at IS NULL AND d.next_attempt_at<=now()
       ORDER BY d.next_attempt_at,d.id LIMIT 1 FOR SHARE OF s FOR UPDATE OF d SKIP LOCKED`,
    );
    if (!job) return;
    const policy = await notificationPolicy(manager, job.type, job.sent_at);
    const [wait] = await guestWaits(manager, [job.outbound_id]);
    let reason = wait ? wait.reason : 'SOURCE_MISSING';
    if (!policy.enabled) reason = 'NOTIFICATION_DISABLED';
    else if (!this.feishu.configured) reason = 'FEISHU_NOT_CONFIGURED';
    else if (wait && !reason) {
      if (wait.owner_id !== job.owner_id) {
        await rerouteGuestWait(manager, wait, policy.resume);
        return null;
      }
      const recipients = await websiteNotificationRecipients(
        manager,
        wait.owner_id,
        job.type,
      );
      if (!recipients.some((r) => r.openId === job.open_id))
        reason = 'RECIPIENT_UNAVAILABLE';
    }
    if (reason || policy.resume) {
      await manager.query(
        'UPDATE guest_reply_deliveries SET status=$2,error_code=$3,digest_at=$4 WHERE id=$1',
        [job.id, reason ? 'skipped' : 'pending', reason, policy.resume],
      );
      return null;
    }
    const url =
      wait.type === 'mail_no_reply'
        ? this.feishu.mailThreadUrl(
            wait.mailbox,
            wait.conversation_id,
            wait.outbound_id,
          )
        : this.feishu.conversationUrl(wait.conversation_id);
    const text = formatGuestReplyReminder(
      wait.type,
      wait.name,
      wait.subject,
      wait.sent_at,
      url,
    );
    await manager.query(
      "UPDATE guest_reply_deliveries SET status='sending',claimed_at=clock_timestamp(),attempts=attempts+1 WHERE id=$1",
      [job.id],
    );
    return { job, text };
  }

  async drain() {
    const full = await this.db.transaction(async (manager) => {
      await manager.query(`UPDATE guest_reply_deliveries SET status='unknown',error_code='DELIVERY_OUTCOME_UNKNOWN'
        WHERE status='sending' AND claimed_at<now()-interval '2 minutes'`);
      return this.prepare(manager);
    });
    for (let n = 0; n < batchSize; n++) {
      const claim = await this.db.transaction((manager) => this.claim(manager));
      if (claim === undefined) return full;
      if (!claim) continue;
      const { job, text } = claim;
      let messageId: string;
      try {
        ({ messageId } = await this.feishu.sendText(job.open_id, text, job.id));
      } catch (error) {
        const failure = directDeliveryFailure(error, job.attempts + 1);
        await this.db.query(
          `UPDATE guest_reply_deliveries SET status=$2,error_code=$3,
          next_attempt_at=clock_timestamp()+$4::int*interval '1 second' WHERE id=$1 AND status='sending'`,
          [job.id, failure.status, failure.errorCode, failure.retryAfter],
        );
        continue;
      }
      await this.db.query(
        `UPDATE guest_reply_deliveries SET status='sent',error_code=NULL,sent_at=clock_timestamp(),message_id=$2
        WHERE id=$1 AND status='sending'`,
        [job.id, messageId],
      );
    }
    return true;
  }
}
