import { MigrationInterface, QueryRunner } from 'typeorm';

const previousTypes = `'whatsapp_unassigned','whatsapp_message','whatsapp_assignment','mail_unassigned',
  'linxi_ledger_review','linxi_ledger_operate','website_ledger_review','website_ledger_operate','inquiry_follow_up'`;

export class AddMailAssignmentNotifications1796256033000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      ALTER TABLE feishu_notification_settings DROP CONSTRAINT feishu_notification_settings_type_check,
        ADD CONSTRAINT feishu_notification_settings_type_check CHECK(type IN (${previousTypes},'mail_assignment'));
      INSERT INTO feishu_notification_settings(type) VALUES ('mail_assignment');
      CREATE TABLE mail_assignment_deliveries (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        assignment_id uuid NOT NULL UNIQUE REFERENCES mail_assignments(id),
        thread_id uuid NOT NULL REFERENCES mail_threads(id), first_message_id uuid NOT NULL,
        recipient_id uuid NOT NULL REFERENCES users(id), open_id varchar(100) NOT NULL,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed','unknown','skipped')),
        attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0), next_attempt_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(), claimed_at timestamptz, sent_at timestamptz, message_id text,
        error_code text, digest_at timestamptz, digest_id uuid REFERENCES feishu_notification_digests(id),
        FOREIGN KEY(thread_id,first_message_id) REFERENCES mail_messages(thread_id,id)
      );
      CREATE INDEX mail_assignment_direct_due ON mail_assignment_deliveries(next_attempt_at,id)
        WHERE status='pending' AND digest_at IS NULL;
      CREATE INDEX mail_assignment_digest_due ON mail_assignment_deliveries(digest_at,open_id)
        WHERE status='pending' AND digest_at IS NOT NULL;
      CREATE INDEX mail_assignment_pending_thread ON mail_assignment_deliveries(thread_id)
        WHERE status IN ('pending','sending');
      CREATE VIEW feishu_pending_digest_items_with_assignments AS
        SELECT * FROM feishu_pending_digest_items_with_mail
        UNION ALL SELECT id,'mail_assignment',thread_id,open_id,digest_at,digest_id,created_at,created_at
        FROM mail_assignment_deliveries WHERE status='pending' AND digest_at IS NOT NULL;
    `);
  }

  async down(q: QueryRunner) {
    await q.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM mail_assignment_deliveries) OR EXISTS (
          SELECT 1 FROM feishu_notification_settings WHERE type='mail_assignment' AND version<>1
        ) THEN RAISE EXCEPTION 'Retain mail assignment delivery history and settings'; END IF;
      END $$;
      DROP VIEW feishu_pending_digest_items_with_assignments;
      DROP TABLE mail_assignment_deliveries;
      DELETE FROM feishu_notification_settings WHERE type='mail_assignment';
      ALTER TABLE feishu_notification_settings DROP CONSTRAINT feishu_notification_settings_type_check,
        ADD CONSTRAINT feishu_notification_settings_type_check CHECK(type IN (${previousTypes}));
    `);
  }
}
