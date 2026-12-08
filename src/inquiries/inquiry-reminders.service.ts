import type { LoginScope } from '../users/user-identity.entity';
import { notificationAccess } from '../notifications/identity-notifications';
import { notificationPolicy } from '../notifications/notification-settings';
import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { FeishuService } from '../feishu/feishu.service';
import { formatInquiryFollowUpReminder } from '../feishu/inquiry-follow-up-reminder';

interface Job {
  id: string;
  inquiry_id: string;
  follow_up_id: string;
  status: string;
  claimed_at: Date | null;
  created_at: Date;
}
interface Recipient {
  id: string;
  openId: string;
}
@Injectable()
export class InquiryRemindersService implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private readonly logger = new Logger(InquiryRemindersService.name);
  constructor(
    private readonly db: DataSource,
    private readonly feishu: FeishuService,
  ) {}
  onModuleInit() {
    this.timer = setInterval(() => {
      if (!this.running)
        this.running = this.drain()
          .catch(() => this.logger.error('Inquiry reminder worker failed'))
          .finally(() => {
            this.running = undefined;
          });
    }, 5000);
    this.timer.unref();
  }
  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.running;
  }
  async availability(manager: EntityManager, inquiryId: string) {
    if (!this.feishu.configured)
      return {
        available: false,
        reason: 'FEISHU_NOT_CONFIGURED',
        recipientId: null,
      };
    const recipient = await this.recipient(manager, inquiryId);
    return {
      available: !!recipient,
      reason: recipient ? null : 'FOLLOW_UP_RECIPIENT_UNAVAILABLE',
      recipientId: recipient?.id ?? null,
    };
  }
  private async recipient(
    manager: EntityManager,
    inquiryId: string,
  ): Promise<Recipient | undefined> {
    const rows = await manager.query<
      (Recipient & {
        scope: LoginScope;
        roles: string[];
        username: string;
        settings: Record<string, boolean> | null;
      })[]
    >(
      `SELECT u.id,u.username,u.feishu_open_id AS "openId",i.scope,array_agg(DISTINCT r.code) AS roles,
        (SELECT settings FROM identity_access_settings WHERE identity_id=i.id) AS settings
        FROM inquiries q JOIN users u ON u.id=q.owner_id JOIN user_identities i ON i.user_id=u.id AND i.scope=q.business_unit
        JOIN identity_roles ir ON ir.identity_id=i.id JOIN roles r ON r.id=ir.role_id AND r.is_enabled
        WHERE q.id=$1 AND u.status='enabled' AND u.deleted_at IS NULL AND btrim(u.feishu_open_id)<>''
        GROUP BY u.id,i.id`,
      [inquiryId],
    );
    return rows.find(
      (row) =>
        notificationAccess('inquiry_follow_up', row.scope, row).effective,
    );
  }
  async drain() {
    // A persisted claim survives process death. Ambiguous deliveries are never automatically resent.
    await this.db.query(
      `UPDATE inquiry_follow_up_reminders SET status='failed',delivery_unknown=true,error_code='DELIVERY_OUTCOME_UNKNOWN',updated_at=now() WHERE status='sending' AND claimed_at<now()-interval '2 minutes'`,
    );
    for (let n = 0; n < 10; n++) {
      const candidate = await this.db.query<Job[]>(
        `SELECT * FROM inquiry_follow_up_reminders WHERE status='pending' AND digest_at IS NULL AND due_at<=now() ORDER BY due_at,id LIMIT 1`,
      );
      if (!candidate[0]) break;
      const job = candidate[0];
      const claimed = await this.db.transaction(async (manager) => {
        await manager.query('SELECT id FROM inquiries WHERE id=$1 FOR UPDATE', [
          job.inquiry_id,
        ]);
        const [rows] = await manager.query<[Job[], number]>(
          `UPDATE inquiry_follow_up_reminders SET status='sending',claimed_at=now(),updated_at=now() WHERE id=$1 AND status='pending' AND digest_at IS NULL RETURNING *`,
          [job.id],
        );
        return !!rows.length;
      });
      if (!claimed) continue;
      const payload = await this.db.transaction(async (manager) => {
        const [inquiry] = await manager.query<
          {
            id: string;
            code: string;
            status: string;
            deleted_at: Date | null;
            next_follow_up_at: string | null;
          }[]
        >('SELECT * FROM inquiries WHERE id=$1 FOR UPDATE', [job.inquiry_id]);
        const [current] = await manager.query<Job[]>(
          'SELECT * FROM inquiry_follow_up_reminders WHERE id=$1 FOR UPDATE',
          [job.id],
        );
        if (current?.status !== 'sending') return null;
        if (
          !inquiry ||
          inquiry.deleted_at ||
          ['lost', 'archived'].includes(inquiry.status)
        ) {
          await manager.query(
            `UPDATE inquiry_follow_up_reminders SET status='cancelled',updated_at=now() WHERE id=$1`,
            [job.id],
          );
          return null;
        }
        const policy = await notificationPolicy(
          manager,
          'inquiry_follow_up',
          current.created_at,
        );
        if (!policy.enabled) {
          await manager.query(
            `UPDATE inquiry_follow_up_reminders SET status='cancelled',error_code='NOTIFICATION_DISABLED',updated_at=now() WHERE id=$1`,
            [job.id],
          );
          return null;
        }
        if (policy.resume) {
          await manager.query(
            `UPDATE inquiry_follow_up_reminders SET status='pending',digest_at=$2,claimed_at=NULL WHERE id=$1`,
            [job.id, policy.resume],
          );
          return null;
        }
        const recipient = await this.recipient(manager, job.inquiry_id);
        if (!this.feishu.configured || !recipient) {
          await manager.query(
            `UPDATE inquiry_follow_up_reminders SET status='failed',error_code=$2,updated_at=now() WHERE id=$1`,
            [
              job.id,
              this.feishu.configured
                ? 'FOLLOW_UP_RECIPIENT_UNAVAILABLE'
                : 'FEISHU_NOT_CONFIGURED',
            ],
          );
          return null;
        }
        await manager.query(
          'UPDATE inquiry_follow_up_reminders SET recipient_id=$2 WHERE id=$1',
          [job.id, recipient.id],
        );
        return {
          openId: recipient.openId,
          code: inquiry.code,
          nextFollowUpAt: inquiry.next_follow_up_at,
        };
      });
      if (!payload) continue;
      try {
        const { messageId } = await this.feishu.sendText(
          payload.openId,
          formatInquiryFollowUpReminder(payload.code, payload.nextFollowUpAt),
          job.id,
        );
        await this.db.query(
          `UPDATE inquiry_follow_up_reminders SET status='sent',sent_at=now(),message_id=$2,error_code=NULL,updated_at=now() WHERE id=$1 AND status='sending'`,
          [job.id, messageId],
        );
      } catch {
        await this.db.query(
          `UPDATE inquiry_follow_up_reminders SET status='failed',delivery_unknown=true,error_code='DELIVERY_OUTCOME_UNKNOWN',updated_at=now() WHERE id=$1 AND status='sending'`,
          [job.id],
        );
      }
    }
  }
}
