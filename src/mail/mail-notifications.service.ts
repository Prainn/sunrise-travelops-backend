import { NotificationPoller } from '../notifications/notification-poller';
import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { directDeliveryFailure } from '../feishu/direct-delivery-failure';
import { FeishuService } from '../feishu/feishu.service';
import { formatMailReminder } from '../feishu/mail-reminder';
import {
  mailDeliveryTables,
  notificationPolicy,
  NOTIFICATION_TYPES,
} from '../notifications/notification-settings';
import { websiteNotificationRecipients } from '../notifications/website-notification-recipients';

interface MailDelivery {
  id: string;
  thread_id: string;
  attempts: number;
  open_id: string;
  created_at: Date;
  first_message_id: string;
  assignment_id?: string;
  owner_id?: string | null;
  recipient_id: string;
}

@Injectable()
export class MailNotificationsService implements OnModuleInit, OnModuleDestroy {
  private readonly poller = new NotificationPoller(
    10000,
    () => this.drain(),
    () => this.logger.error('Mail notification worker failed'),
    'mail',
  );
  private readonly logger = new Logger(MailNotificationsService.name);

  constructor(
    private readonly db: DataSource,
    private readonly feishu: FeishuService,
  ) {}

  onModuleInit() {
    this.poller.start(this.db);
  }

  async onModuleDestroy() {
    await this.poller.stop();
  }

  async drain() {
    const inbound = await this.drainType('mail_unassigned');
    const assignment = await this.drainType('mail_assignment');
    const reply = await this.drainType('mail_reply');
    return inbound || assignment || reply;
  }

  private async drainType(type: keyof typeof mailDeliveryTables) {
    const table = mailDeliveryTables[type];
    await this.db.query(
      `UPDATE ${table} SET status='unknown',error_code='DELIVERY_OUTCOME_UNKNOWN'
       WHERE status='sending' AND claimed_at<now()-interval '2 minutes'`,
    );
    for (let n = 0; n < 20; n++) {
      const [[job]] = await this.db.query<[MailDelivery[], number]>(
        `WITH candidate AS (SELECT id FROM ${table} WHERE status='pending' AND digest_at IS NULL
          AND next_attempt_at<=now() ORDER BY next_attempt_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
         UPDATE ${table} d SET status='sending',claimed_at=now(),attempts=attempts+1
         FROM candidate c WHERE d.id=c.id RETURNING d.*`,
      );
      if (!job) return false;
      await this.db.transaction(async (manager) => {
        // Serialize the eligibility check and send with assigning the thread, as in WhatsApp.
        const [thread] = await manager.query<
          { mailbox: string; name: string; owner_id: string | null }[]
        >(
          `SELECT mailbox,coalesce(nullif(manual_customer_name,''),nullif(customer_name,''),customer_email) AS name,owner_id
           FROM mail_threads WHERE id=$1 AND has_inbound FOR UPDATE`,
          [job.thread_id],
        );
        const policy = await notificationPolicy(manager, type, job.created_at);
        const [claimed] = await manager.query<{ id: string }[]>(
          `SELECT id FROM ${table} WHERE id=$1 AND status='sending' FOR UPDATE`,
          [job.id],
        );
        if (!claimed) return;
        let reason: string | undefined;
        if (!policy.enabled) reason = 'NOTIFICATION_DISABLED';
        else if (
          !thread ||
          thread.owner_id !==
            (job.assignment_id ? job.recipient_id : (job.owner_id ?? null))
        )
          reason = 'ASSIGNMENT_CHANGED';
        else if (!this.feishu.configured) reason = 'FEISHU_NOT_CONFIGURED';
        else {
          const recipients = await websiteNotificationRecipients(
            manager,
            thread.owner_id,
            type,
          );
          if (!recipients.some((row) => row.openId === job.open_id))
            reason = 'RECIPIENT_UNAVAILABLE';
        }
        if (reason) {
          await manager.query(
            `UPDATE ${table} SET status='skipped',error_code=$2 WHERE id=$1`,
            [job.id, reason],
          );
          return;
        }
        if (policy.resume) {
          await manager.query(
            `UPDATE ${table} SET status='pending',digest_at=$2,attempts=attempts-1,claimed_at=NULL WHERE id=$1`,
            [job.id, policy.resume],
          );
          return;
        }
        const [first] = await manager.query<
          { subject: string; occurred_at: Date }[]
        >('SELECT subject,occurred_at FROM mail_messages WHERE id=$1', [
          job.first_message_id,
        ]);
        const [assignment] = job.assignment_id
          ? await manager.query<{ previous_owner_id: string | null }[]>(
              'SELECT previous_owner_id FROM mail_assignments WHERE id=$1',
              [job.assignment_id],
            )
          : [];
        const text = formatMailReminder(
          thread.name,
          first.subject,
          first.occurred_at,
          this.feishu.mailThreadUrl(
            thread.mailbox,
            job.thread_id,
            job.first_message_id,
          ),
          assignment
            ? assignment.previous_owner_id
              ? '邮件改派给你'
              : '邮件分配给你'
            : NOTIFICATION_TYPES[type],
        );
        try {
          const result = await this.feishu.sendText(job.open_id, text, job.id);
          await manager.query(
            `UPDATE ${table} SET status='sent',sent_at=now(),message_id=$2,error_code=NULL WHERE id=$1`,
            [job.id, result.messageId],
          );
        } catch (error) {
          const { status, errorCode, retryAfter } = directDeliveryFailure(
            error,
            job.attempts,
          );
          await manager.query(
            `UPDATE ${table} SET status=$2,error_code=$3,next_attempt_at=now()+($4::int*interval '1 second') WHERE id=$1`,
            [job.id, status, errorCode, retryAfter],
          );
        }
      });
    }
    return true;
  }
}
