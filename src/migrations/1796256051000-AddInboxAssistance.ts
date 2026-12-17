import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddInboxAssistance1796256051000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
    ALTER TABLE website_ai_settings
      ADD COLUMN suggestion_enabled boolean NOT NULL DEFAULT false,
      ADD COLUMN message_translation_enabled boolean NOT NULL DEFAULT false;
    CREATE TABLE whatsapp_suggestion_preferences (
      identity_id uuid PRIMARY KEY REFERENCES user_identities(id) ON DELETE CASCADE,
      enabled boolean NOT NULL
    );
    CREATE TABLE whatsapp_message_translations (
      message_id uuid NOT NULL REFERENCES whatsapp_messages(id) ON DELETE CASCADE,
      source_hash bytea NOT NULL CHECK(octet_length(source_hash)=32),
      target text NOT NULL CHECK(target IN ('en','zh')),
      translation text NOT NULL CHECK(btrim(translation)<>''),
      PRIMARY KEY(message_id,source_hash)
    );
    CREATE TABLE whatsapp_ai_usage_daily (
      day date NOT NULL, feature text NOT NULL CHECK(feature IN ('suggestion','translation')),
      input_tokens bigint CHECK(input_tokens>=0),output_tokens bigint CHECK(output_tokens>=0),
      total_tokens bigint CHECK(total_tokens>=0),cost numeric(24,9) CHECK(cost>=0),
      PRIMARY KEY(day,feature)
    );
    ALTER TABLE mail_threads ADD COLUMN blocked_at timestamptz;
    CREATE TABLE mail_sender_blocks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      mailbox text NOT NULL, sender text NOT NULL CHECK(sender=lower(btrim(sender)) AND sender<>'' AND sender<>lower(mailbox)),
      blocked_at timestamptz NOT NULL DEFAULT clock_timestamp(), released_at timestamptz,
      CHECK(released_at IS NULL OR released_at>=blocked_at)
    );
    CREATE UNIQUE INDEX mail_one_active_block ON mail_sender_blocks(mailbox,sender) WHERE released_at IS NULL;
    CREATE INDEX mail_block_history ON mail_sender_blocks(mailbox,sender,blocked_at);
    CREATE TABLE mail_suppressed_ids (
      mailbox text NOT NULL, provider_id text NOT NULL, PRIMARY KEY(mailbox,provider_id)
    );
  `);
  }
  down(): Promise<void> {
    return Promise.reject(
      new Error(
        'Retain sender blocks, translations and usage on application rollback',
      ),
    );
  }
}
