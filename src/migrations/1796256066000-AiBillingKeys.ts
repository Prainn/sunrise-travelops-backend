import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AiBillingKeys1796256066000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      CREATE TABLE website_ai_keys (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        provider text NOT NULL CHECK(provider IN ('deepseek','bailian')),
        fingerprint text NOT NULL,
        suffix text NOT NULL CHECK(char_length(suffix) <= 4),
        active boolean NOT NULL DEFAULT false,
        activated_at timestamptz,
        inferred_from timestamptz,
        registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE(provider,fingerprint)
      );
      CREATE UNIQUE INDEX ai_keys_active ON website_ai_keys(provider) WHERE active;
      ALTER TABLE website_ai_calls ADD COLUMN key_id uuid REFERENCES website_ai_keys(id);
      CREATE INDEX ai_calls_key_time ON website_ai_calls(key_id,started_at);
    `);
  }
  down(): Promise<void> {
    return Promise.reject(new Error('Keep AI billing history on rollback'));
  }
}
