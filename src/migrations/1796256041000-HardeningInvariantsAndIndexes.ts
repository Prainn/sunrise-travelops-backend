import { MigrationInterface, QueryRunner } from 'typeorm';

function ledgerGuard(allowUnlinkDeleted: boolean) {
  return `CREATE OR REPLACE FUNCTION whatsapp_lock_ledger_owner() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE i website_inquiries%ROWTYPE;
    BEGIN
      IF TG_OP='UPDATE' AND OLD.website_inquiry_id IS NOT NULL AND OLD.website_inquiry_id IS DISTINCT FROM NEW.website_inquiry_id THEN
        ${
          allowUnlinkDeleted
            ? `IF NEW.website_inquiry_id IS NULL AND EXISTS(SELECT 1 FROM website_inquiries WHERE id=OLD.website_inquiry_id AND deleted_at IS NOT NULL) THEN
          RETURN NEW;
        END IF;`
            : ''
        }
        RAISE EXCEPTION 'Linked inquiry cannot be changed' USING ERRCODE='23514';
      END IF;
      IF NEW.website_inquiry_id IS NOT NULL THEN
        SELECT * INTO i FROM website_inquiries WHERE id=NEW.website_inquiry_id FOR UPDATE;
        IF i.business_unit<>'website' OR i.deleted_at IS NOT NULL OR i.owner_id IS DISTINCT FROM NEW.creator_id THEN
          RAISE EXCEPTION 'Ledger inquiry owner or scope mismatch' USING ERRCODE='23514';
        END IF;
        UPDATE whatsapp_conversations SET assignment_locked_at=coalesce(assignment_locked_at,now()),version=version+1,updated_at=now()
        WHERE inquiry_id=NEW.website_inquiry_id AND assignment_locked_at IS NULL;
      END IF;
      RETURN NEW;
    END $$;`;
}

export class HardeningInvariantsAndIndexes1796256041000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE auth_account_sessions ADD COLUMN IF NOT EXISTS origin_user_id uuid REFERENCES users(id);
      UPDATE auth_account_sessions SET origin_user_id = user_id WHERE origin_user_id IS NULL;
      CREATE INDEX IF NOT EXISTS auth_account_sessions_origin_user ON auth_account_sessions(origin_user_id);

      ${ledgerGuard(true)}

      ALTER TABLE tours DROP CONSTRAINT IF EXISTS chk_tours_drop_not_before_pickup;
      ALTER TABLE tours ADD CONSTRAINT chk_tours_drop_not_before_pickup CHECK (drop_at >= pickup_at) NOT VALID;

      CREATE INDEX IF NOT EXISTS website_days_itinerary_id ON website_days(itinerary_id, day_number);
      CREATE INDEX IF NOT EXISTS whatsapp_conversations_owner_state ON whatsapp_conversations(owner_id, state);
      CREATE INDEX IF NOT EXISTS whatsapp_conversations_contact ON whatsapp_conversations(contact_id);
      CREATE INDEX IF NOT EXISTS whatsapp_messages_conv_occurred_seq ON whatsapp_messages(conversation_id, occurred_at DESC, seq DESC);
      CREATE INDEX IF NOT EXISTS whatsapp_messages_media_asset ON whatsapp_messages((attachment->>'mediaAssetId')) WHERE attachment ? 'mediaAssetId';
      CREATE INDEX IF NOT EXISTS itinerary_quotes_inquiry_created ON itinerary_quotes(inquiry_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS tours_active_occupy ON tours(occupy_from, occupy_to) WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS operation_logs_scope_time ON operation_logs(scope, time DESC, id DESC);
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DROP INDEX IF EXISTS operation_logs_scope_time;
      DROP INDEX IF EXISTS tours_active_occupy;
      DROP INDEX IF EXISTS itinerary_quotes_inquiry_created;
      DROP INDEX IF EXISTS whatsapp_messages_media_asset;
      DROP INDEX IF EXISTS whatsapp_messages_conv_occurred_seq;
      DROP INDEX IF EXISTS whatsapp_conversations_contact;
      DROP INDEX IF EXISTS whatsapp_conversations_owner_state;
      DROP INDEX IF EXISTS website_days_itinerary_id;

      ALTER TABLE tours DROP CONSTRAINT IF EXISTS chk_tours_drop_not_before_pickup;

      ${ledgerGuard(false)}

      DROP INDEX IF EXISTS auth_account_sessions_origin_user;
      ALTER TABLE auth_account_sessions DROP COLUMN IF EXISTS origin_user_id;
    `);
  }
}
