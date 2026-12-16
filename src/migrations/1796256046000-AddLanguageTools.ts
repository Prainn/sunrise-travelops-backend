import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddLanguageTools1796256046000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      ALTER TABLE website_ai_settings
        ADD COLUMN translation_enabled boolean NOT NULL DEFAULT false,
        ADD COLUMN polish_enabled boolean NOT NULL DEFAULT false;
      CREATE TABLE website_language_tasks (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        identity_id uuid NOT NULL, actor_id uuid NOT NULL, actor_name text NOT NULL, username text NOT NULL,
        request_id uuid NOT NULL, UNIQUE(identity_id,request_id),
        mode text NOT NULL CHECK(mode IN ('translate','polish')),
        direction text NOT NULL CHECK(direction IN ('auto','zh-en','en-zh')),
        CHECK(mode='translate' OR direction='auto'),
        source_language text CHECK(source_language IN ('zh','en')),
        input text NOT NULL CHECK(char_length(input) BETWEEN 1 AND 16000 AND input ~ '[^[:space:]]'),
        result text, model text NOT NULL, usage jsonb, failure text,
        created_at timestamptz NOT NULL DEFAULT now(),
        status text NOT NULL DEFAULT 'running',
        CHECK ((status='running' AND result IS NULL AND failure IS NULL)
          OR (status='completed' AND result IS NOT NULL AND source_language IS NOT NULL AND failure IS NULL)
          OR (status='failed' AND result IS NULL AND failure IS NOT NULL))
      );
      CREATE UNIQUE INDEX website_language_running ON website_language_tasks(identity_id) WHERE status='running';
      CREATE INDEX website_language_recent ON website_language_tasks(created_at DESC,id DESC);
    `);
  }
  down(): Promise<void> {
    return Promise.reject(
      new Error('Retain language records on application rollback'),
    );
  }
}
