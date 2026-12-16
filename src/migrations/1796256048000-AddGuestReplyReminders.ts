import { MigrationInterface, QueryRunner } from 'typeorm';

const previous = `'whatsapp_unassigned','whatsapp_message','whatsapp_assignment','mail_unassigned','mail_assignment','mail_reply',
  'linxi_ledger_review','linxi_ledger_operate','website_ledger_review','website_ledger_operate','inquiry_follow_up'`;
const types = "'mail_no_reply','whatsapp_no_reply'";

export class AddGuestReplyReminders1796256048000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      ALTER TABLE feishu_notification_settings DROP CONSTRAINT feishu_notification_settings_type_check,
        ADD CONSTRAINT feishu_notification_settings_type_check CHECK(type IN (${previous},${types}));
      INSERT INTO feishu_notification_settings(type,last_disabled_at) VALUES
        ('mail_no_reply',clock_timestamp()),('whatsapp_no_reply',clock_timestamp());
      ALTER TABLE mail_messages ADD COLUMN automated boolean NOT NULL DEFAULT false;
      ALTER TABLE whatsapp_messages ADD COLUMN confirmed_sent_at timestamptz;
      CREATE INDEX whatsapp_guest_response ON whatsapp_messages(conversation_id,occurred_at)
        WHERE direction='inbound' AND source='customer' AND kind NOT IN ('reaction','edit','system');

      CREATE INDEX whatsapp_guest_sent ON whatsapp_messages(conversation_id,coalesce(confirmed_sent_at,occurred_at),id)
        WHERE direction='outbound' AND status IN ('sent','delivered','read') AND kind NOT IN ('reaction','edit','system');
      CREATE TABLE guest_reply_waits (
        outbound_id uuid PRIMARY KEY, type text NOT NULL REFERENCES feishu_notification_settings(type) CHECK(type IN (${types})),
        conversation_id uuid NOT NULL, sent_at timestamptz NOT NULL, due_at timestamptz NOT NULL,
        checked_at timestamptz, cancelled boolean NOT NULL DEFAULT false, error_code text
      );
      CREATE INDEX guest_reply_due ON guest_reply_waits(due_at,outbound_id) WHERE checked_at IS NULL;
      CREATE INDEX guest_reply_source ON guest_reply_waits(type,conversation_id);
      CREATE TABLE guest_reply_deliveries (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), outbound_id uuid NOT NULL REFERENCES guest_reply_waits(outbound_id),
        owner_id uuid REFERENCES users(id), open_id text NOT NULL, UNIQUE(outbound_id,open_id),
        status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','skipped','failed','unknown')),
        attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
        claimed_at timestamptz, sent_at timestamptz, message_id text, error_code text,
        digest_at timestamptz, digest_id uuid REFERENCES feishu_notification_digests(id)
      );
      CREATE INDEX guest_reply_pending ON guest_reply_deliveries(next_attempt_at,id) WHERE status='pending' AND digest_at IS NULL;
      CREATE INDEX guest_reply_digest ON guest_reply_deliveries(digest_at,open_id) WHERE status='pending' AND digest_at IS NOT NULL;
      CREATE INDEX guest_reply_members ON guest_reply_deliveries(digest_id) WHERE status='pending' AND digest_id IS NOT NULL;
      CREATE INDEX guest_reply_sending ON guest_reply_deliveries(claimed_at) WHERE status='sending';

      -- One immutable identity per successful send, including provider confirmations of a local outbox row.
      CREATE FUNCTION guest_reply_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE moment timestamptz := NEW.occurred_at; source_id uuid; inactive boolean; kind text := TG_ARGV[0];
      BEGIN
        IF kind='mail_no_reply' THEN
          source_id := NEW.thread_id;
          SELECT archived INTO inactive FROM mail_threads WHERE id=source_id;
        ELSE
          moment := coalesce(NEW.confirmed_sent_at,moment);
          source_id := NEW.conversation_id;
          SELECT state<>'open' INTO inactive FROM whatsapp_conversations WHERE id=source_id;
        END IF;
        INSERT INTO guest_reply_waits(outbound_id,type,conversation_id,sent_at,due_at,cancelled,checked_at,error_code)
          SELECT NEW.id,kind,source_id,moment,moment+interval '72 hours',inactive,
            CASE WHEN inactive OR NOT enabled THEN now() END,
            CASE WHEN inactive THEN 'CONVERSATION_CLOSED' WHEN NOT enabled THEN 'NOTIFICATION_DISABLED' END
          FROM feishu_notification_settings WHERE type=kind AND moment>last_disabled_at
          ON CONFLICT(outbound_id) DO UPDATE SET sent_at=excluded.sent_at,due_at=excluded.due_at
            WHERE guest_reply_waits.checked_at IS NULL AND guest_reply_waits.sent_at<>excluded.sent_at;
        RETURN NEW;
      END $$;
      CREATE TRIGGER guest_reply_mail AFTER INSERT OR UPDATE OF state,occurred_at ON mail_messages
        FOR EACH ROW WHEN (NEW.direction='outbound' AND NEW.state='sent' AND NOT NEW.automated)
        EXECUTE FUNCTION guest_reply_enqueue('mail_no_reply');
      CREATE TRIGGER guest_reply_whatsapp AFTER INSERT OR UPDATE OF status ON whatsapp_messages
        FOR EACH ROW WHEN (NEW.direction='outbound' AND NEW.status IN ('sent','delivered','read')
          AND NEW.kind NOT IN ('reaction','edit','system')) EXECUTE FUNCTION guest_reply_enqueue('whatsapp_no_reply');

      -- Reopening a closed consultation or archived thread must never revive a wait.
      CREATE FUNCTION guest_reply_close() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE guest_reply_waits w SET cancelled=true,checked_at=coalesce(checked_at,now()),error_code='CONVERSATION_CLOSED'
        WHERE type=TG_ARGV[0] AND conversation_id=NEW.id AND NOT cancelled AND
          (checked_at IS NULL OR EXISTS(SELECT 1 FROM guest_reply_deliveries d WHERE d.outbound_id=w.outbound_id AND d.status='pending'));
        RETURN NEW;
      END $$;
      CREATE TRIGGER guest_reply_mail_closed AFTER UPDATE OF archived ON mail_threads
        FOR EACH ROW WHEN (NEW.archived AND NOT OLD.archived) EXECUTE FUNCTION guest_reply_close('mail_no_reply');
      CREATE TRIGGER guest_reply_whatsapp_closed AFTER UPDATE OF state ON whatsapp_conversations
        FOR EACH ROW WHEN (NEW.state<>'open' AND OLD.state='open') EXECUTE FUNCTION guest_reply_close('whatsapp_no_reply');

      CREATE VIEW feishu_pending_digest_items_with_guest_waits AS
        SELECT * FROM feishu_pending_digest_items_with_replies
        UNION ALL SELECT d.id,w.type,w.outbound_id,d.open_id,d.digest_at,d.digest_id,w.sent_at,w.checked_at
          FROM guest_reply_deliveries d JOIN guest_reply_waits w USING(outbound_id)
          WHERE d.status='pending' AND d.digest_at IS NOT NULL;
    `);
  }
  async down(q: QueryRunner) {
    await q.query(`
      DO $$ BEGIN
        IF EXISTS(SELECT 1 FROM guest_reply_waits) OR EXISTS(SELECT 1 FROM feishu_notification_settings WHERE type IN (${types}) AND version<>1)
          OR EXISTS(SELECT 1 FROM mail_messages WHERE automated) OR EXISTS(SELECT 1 FROM whatsapp_messages WHERE confirmed_sent_at IS NOT NULL)
          THEN RAISE EXCEPTION 'Retain guest reply history and settings'; END IF;
      END $$;
      DROP VIEW feishu_pending_digest_items_with_guest_waits;
      DROP TRIGGER guest_reply_mail_closed ON mail_threads;
      DROP TRIGGER guest_reply_whatsapp_closed ON whatsapp_conversations;
      DROP FUNCTION guest_reply_close();
      DROP TRIGGER guest_reply_mail ON mail_messages;
      DROP TRIGGER guest_reply_whatsapp ON whatsapp_messages;
      DROP FUNCTION guest_reply_enqueue();
      DROP TABLE guest_reply_deliveries,guest_reply_waits;
      DROP INDEX whatsapp_guest_response,whatsapp_guest_sent;
      ALTER TABLE whatsapp_messages DROP COLUMN confirmed_sent_at;
      ALTER TABLE mail_messages DROP COLUMN automated;
      DELETE FROM feishu_notification_settings WHERE type IN (${types});
      ALTER TABLE feishu_notification_settings DROP CONSTRAINT feishu_notification_settings_type_check,
        ADD CONSTRAINT feishu_notification_settings_type_check CHECK(type IN (${previous}));
    `);
  }
}
