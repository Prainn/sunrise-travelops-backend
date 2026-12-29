import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AssistantProcessing1796256065000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      ALTER TABLE website_ai_forms DROP CONSTRAINT website_ai_forms_state_check,
        ADD CONSTRAINT website_ai_forms_state_check CHECK (state IN ('processing','incomplete','ready','created','cancelled'));
      ALTER TABLE website_kb_parts ADD COLUMN extraction_started_at timestamptz(3);
    `);
  }
  async down(q: QueryRunner) {
    await q.query(`
      ALTER TABLE website_ai_forms DROP CONSTRAINT website_ai_forms_state_check,
        ADD CONSTRAINT website_ai_forms_state_check CHECK (state IN ('incomplete','ready','created','cancelled'));
      ALTER TABLE website_kb_parts DROP COLUMN extraction_started_at;
    `);
  }
}
