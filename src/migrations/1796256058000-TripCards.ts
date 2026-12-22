import { MigrationInterface, QueryRunner } from 'typeorm';

const existingTypes =
  "'whatsapp_unassigned','whatsapp_message','whatsapp_assignment','mail_unassigned','mail_assignment','mail_reply','linxi_ledger_review','linxi_ledger_operate','website_ledger_review','website_ledger_operate','inquiry_follow_up','mail_no_reply','whatsapp_no_reply'";

export class TripCards1796256058000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      ALTER TABLE resource_attractions ADD COLUMN address varchar(500) NOT NULL DEFAULT '';
      CREATE TABLE trip_card_images (
        asset_id uuid PRIMARY KEY REFERENCES oss_resources(id), created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE trip_cards (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        inquiry_id uuid NOT NULL REFERENCES website_inquiries(id),
        itinerary_id uuid NOT NULL REFERENCES website_itineraries(id),
        confirmed_by uuid NOT NULL REFERENCES users(id), confirmed_at timestamptz NOT NULL DEFAULT now(),
        replaced_at timestamptz, revoked_at timestamptz,
        version integer NOT NULL DEFAULT 1 CHECK(version>0), edited_by uuid REFERENCES users(id),
        draft jsonb NOT NULL, started boolean NOT NULL DEFAULT false,
        start_date date, end_date date, published_version int, published_at timestamptz,
        published_by uuid REFERENCES users(id), published_end date,
        access_key text UNIQUE, publication jsonb,
        job_id uuid, job_at timestamptz, failure text,
        CHECK((publication IS NULL)=(access_key IS NULL)),
        CHECK(published_version IS NULL OR published_version<=version)
      );
      CREATE UNIQUE INDEX trip_cards_current ON trip_cards(inquiry_id) WHERE replaced_at IS NULL;
      CREATE INDEX trip_cards_upcoming ON trip_cards(start_date,id) WHERE replaced_at IS NULL;
      CREATE VIEW trip_card_owners AS SELECT i.id AS inquiry_id,i.owner_id,
        coalesce((SELECT t.operator_id FROM tours t WHERE t.business_unit='website' AND t.source_module='website'
          AND t.inquiry_id=i.id AND t.status='active' ORDER BY t.created_at DESC LIMIT 1),
          (SELECT l.operator_id FROM direct_ledgers l WHERE l.business_unit='website' AND l.website_inquiry_id=i.id
          ORDER BY l.created_at DESC,l.id DESC LIMIT 1)) AS operator_id
        FROM website_inquiries i WHERE i.deleted_at IS NULL AND i.business_unit='website';
      CREATE TABLE trip_card_reminders (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), card_id uuid NOT NULL REFERENCES trip_cards(id),
        stage text NOT NULL CHECK(stage IN ('prepare','departure')), due_at timestamptz NOT NULL,
        checked_at timestamptz, cancelled boolean NOT NULL DEFAULT false,
        UNIQUE(card_id,stage,due_at)
      );
      CREATE INDEX trip_card_due ON trip_card_reminders(due_at) WHERE NOT cancelled AND checked_at IS NULL;
      CREATE TABLE trip_card_deliveries (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), reminder_id uuid NOT NULL REFERENCES trip_card_reminders(id),
        recipient_id uuid NOT NULL REFERENCES users(id), open_id text, status text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(), next_attempt_at timestamptz NOT NULL DEFAULT now(),
        sent_at timestamptz, claimed_at timestamptz, attempts integer NOT NULL DEFAULT 0,
        digest_at timestamptz,digest_id uuid REFERENCES feishu_notification_digests(id),
        message_id text,error_code text, UNIQUE(reminder_id,recipient_id), UNIQUE(reminder_id,open_id)
      );
      CREATE INDEX trip_card_pending ON trip_card_deliveries(next_attempt_at,digest_at) WHERE status='pending';
      CREATE VIEW feishu_pending_digest_items_with_cards AS SELECT * FROM feishu_pending_digest_items_with_guest_waits
        UNION ALL SELECT d.id,'trip_card',d.reminder_id,d.open_id,d.digest_at,d.digest_id,r.due_at,r.due_at
        FROM trip_card_deliveries d JOIN trip_card_reminders r ON r.id=d.reminder_id
        WHERE d.status='pending' AND d.digest_at IS NOT NULL;
      ALTER TABLE feishu_notification_settings DROP CONSTRAINT feishu_notification_settings_type_check,
        ADD CONSTRAINT feishu_notification_settings_type_check CHECK(type IN (${existingTypes},'trip_card'));
      INSERT INTO feishu_notification_settings(type) VALUES ('trip_card');
      UPDATE role_menu_configs c SET menu_keys=array_append(menu_keys,'website-trip-cards'),version=version+1
        FROM roles r WHERE r.id=c.role_id AND r.code IN ('ROOT','BUSINESS_MANAGER','COORDINATOR','ADMIN','BOSS','EXECUTIVE')
        AND 'inquiries'=ANY(menu_keys) AND NOT ('website-trip-cards'=ANY(menu_keys));
    `);
  }
  async down(q: QueryRunner) {
    await q.query(`
      DO $$ BEGIN IF EXISTS(SELECT FROM trip_cards) OR EXISTS(SELECT FROM trip_card_images)
      OR EXISTS(SELECT FROM resource_attractions WHERE address<>'') THEN RAISE EXCEPTION 'Trip card data exists'; END IF; END $$;
      UPDATE role_menu_configs SET menu_keys=array_remove(menu_keys,'website-trip-cards'),version=version+1
        WHERE 'website-trip-cards'=ANY(menu_keys);
      DELETE FROM feishu_notification_settings WHERE type='trip_card';
      ALTER TABLE feishu_notification_settings DROP CONSTRAINT feishu_notification_settings_type_check,
        ADD CONSTRAINT feishu_notification_settings_type_check CHECK(type IN (${existingTypes}));
      DROP VIEW feishu_pending_digest_items_with_cards,trip_card_owners;
      DROP TABLE trip_card_deliveries,trip_card_reminders,trip_cards,trip_card_images;
      ALTER TABLE resource_attractions DROP COLUMN address;
    `);
  }
}
