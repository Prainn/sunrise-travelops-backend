import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddLocalMailDeletion1796256034000 implements MigrationInterface {
  async up(r: QueryRunner) {
    await r.query(`
      INSERT INTO permissions(code,name) VALUES ('mail:message:delete','删除系统内邮件');
      ALTER TABLE mail_messages ADD COLUMN deleted_at timestamptz;
      CREATE TABLE mail_hidden_quotes (
        thread_id uuid REFERENCES mail_threads(id) NOT NULL,
        fingerprint bytea NOT NULL, PRIMARY KEY(thread_id,fingerprint)
      );
      CREATE FUNCTION mail_quote_fingerprint(sender text, sent_at text, body text)
      RETURNS bytea LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
        SELECT sha256(convert_to(jsonb_build_array(
          lower(btrim(coalesce(substring(sender FROM '<([^<>[:space:]]+@[^<>[:space:]]+)>'),sender))),
          sent_at,btrim(regexp_replace(body,'[[:space:]]+',' ','g'))
        )::text,'UTF8'))
      $$;
      CREATE VIEW mail_visible_quotes AS
        SELECT q.* FROM mail_message_quotes q JOIN mail_messages m ON m.id=q.message_id
        WHERE m.deleted_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM mail_hidden_quotes h WHERE h.thread_id=m.thread_id
            AND h.fingerprint=mail_quote_fingerprint(q.sender,q.sent_at_text,q.body)
        );
    `);
  }
  async down(r: QueryRunner) {
    await r.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM mail_messages WHERE deleted_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM mail_hidden_quotes)
        THEN RAISE EXCEPTION 'Retain local mail deletions'; END IF;
      END $$;
      DROP VIEW mail_visible_quotes;
      DROP FUNCTION mail_quote_fingerprint(text,text,text);
      DROP TABLE mail_hidden_quotes;
      ALTER TABLE mail_messages DROP COLUMN deleted_at;
      DELETE FROM permissions WHERE code='mail:message:delete';
    `);
  }
}
