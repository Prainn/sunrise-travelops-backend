import { MigrationInterface, QueryRunner } from 'typeorm';

// A populated link stays immutable in both versions of the database trigger.
function ledgerGuard(firstLinkAllowed: boolean) {
  return `CREATE OR REPLACE FUNCTION whatsapp_lock_ledger_owner() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE i website_inquiries%ROWTYPE;
      BEGIN
        IF TG_OP='UPDATE' AND ${firstLinkAllowed ? 'OLD.website_inquiry_id IS NOT NULL AND ' : ''}OLD.website_inquiry_id IS DISTINCT FROM NEW.website_inquiry_id THEN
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
export class AllowInitialLedgerInquiryLink1796256037000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(ledgerGuard(true));
  }
  async down(q: QueryRunner) {
    await q.query(ledgerGuard(false));
  }
}
