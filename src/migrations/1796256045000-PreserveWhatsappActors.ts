import type { MigrationInterface, QueryRunner } from 'typeorm';

export class PreserveWhatsappActors1796256045000 implements MigrationInterface {
  async up(q: QueryRunner) {
    // Keep the backfill and FK switch atomic with respect to concurrent sends.
    await q.query(`
      LOCK TABLE whatsapp_messages, whatsapp_documents IN SHARE ROW EXCLUSIVE MODE;
      CREATE TABLE whatsapp_actor_identities (
        id uuid PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users(id),
        scope text NOT NULL
      );
      INSERT INTO whatsapp_actor_identities(id, user_id, scope)
      SELECT i.id, i.user_id, i.scope FROM user_identities i
      WHERE i.id IN (
        SELECT actor_identity_id FROM whatsapp_messages WHERE actor_identity_id IS NOT NULL
        UNION ALL
        SELECT actor_identity_id FROM whatsapp_documents
      );

      -- A historical reference must never authorize a new send or upload.
      CREATE FUNCTION whatsapp_capture_actor() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        actor_user uuid;
        actor_scope text;
      BEGIN
        SELECT i.user_id, i.scope INTO actor_user, actor_scope
        FROM user_identities i JOIN users u ON u.id = i.user_id
        WHERE i.id = NEW.actor_identity_id AND u.deleted_at IS NULL
        FOR KEY SHARE OF u, i;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Missing WhatsApp login identity' USING ERRCODE = '23503';
        END IF;
        IF TG_TABLE_NAME = 'whatsapp_messages' THEN
          IF NEW.actor_id IS DISTINCT FROM actor_user THEN
            RAISE EXCEPTION 'WhatsApp actor does not match login identity' USING ERRCODE = '23503';
          END IF;
        END IF;
        INSERT INTO whatsapp_actor_identities(id, user_id, scope)
        VALUES (NEW.actor_identity_id, actor_user, actor_scope)
        ON CONFLICT (id) DO NOTHING;
        RETURN NEW;
      END $$;

      CREATE TRIGGER whatsapp_message_actor
        BEFORE INSERT OR UPDATE OF actor_identity_id, actor_id ON whatsapp_messages
        FOR EACH ROW WHEN (NEW.actor_identity_id IS NOT NULL)
        EXECUTE FUNCTION whatsapp_capture_actor();
      CREATE TRIGGER whatsapp_document_actor
        BEFORE INSERT OR UPDATE OF actor_identity_id ON whatsapp_documents
        FOR EACH ROW EXECUTE FUNCTION whatsapp_capture_actor();
      ALTER TABLE whatsapp_messages
        DROP CONSTRAINT whatsapp_messages_actor_identity_id_fkey,
        ADD CONSTRAINT whatsapp_message_actor_fk FOREIGN KEY (actor_identity_id)
          REFERENCES whatsapp_actor_identities(id);
      ALTER TABLE whatsapp_documents
        DROP CONSTRAINT whatsapp_documents_actor_identity_id_fkey,
        ADD CONSTRAINT whatsapp_document_actor_fk FOREIGN KEY (actor_identity_id)
          REFERENCES whatsapp_actor_identities(id);
    `);
  }

  async down(q: QueryRunner) {
    // Validate both old references before removing any history. Once a referenced
    // login has been deleted, restoring the old schema must fail atomically.
    await q.query(`
      ALTER TABLE whatsapp_messages ADD CONSTRAINT whatsapp_messages_actor_identity_id_fkey
        FOREIGN KEY (actor_identity_id) REFERENCES user_identities(id);
      ALTER TABLE whatsapp_documents ADD CONSTRAINT whatsapp_documents_actor_identity_id_fkey
        FOREIGN KEY (actor_identity_id) REFERENCES user_identities(id);
      ALTER TABLE whatsapp_messages DROP CONSTRAINT whatsapp_message_actor_fk;
      ALTER TABLE whatsapp_documents DROP CONSTRAINT whatsapp_document_actor_fk;
      DROP TRIGGER whatsapp_message_actor ON whatsapp_messages;
      DROP TRIGGER whatsapp_document_actor ON whatsapp_documents;
      DROP FUNCTION whatsapp_capture_actor();
      DROP TABLE whatsapp_actor_identities;
    `);
  }
}
