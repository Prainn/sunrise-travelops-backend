import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AssistantIntakeRecords1796256068000 implements MigrationInterface {
  async up(r: QueryRunner): Promise<void> {
    await r.query(`
      CREATE TABLE website_ai_intake_records (
        turn_id uuid NOT NULL REFERENCES website_ai_turns(id) ON DELETE CASCADE,
        attempt int NOT NULL CHECK (attempt > 0),
        kind text NOT NULL CHECK (kind IN ('entry','extract','correct','manual')),
        form_id uuid REFERENCES website_ai_forms(id) ON DELETE CASCADE,
        version int,
        source_turns uuid[] NOT NULL DEFAULT '{}',
        details json NOT NULL,
        saved json,
        recorded_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (turn_id, attempt),
        CHECK (CASE WHEN kind='entry' THEN form_id IS NULL AND version IS NULL AND saved IS NULL
                    ELSE form_id IS NOT NULL AND version IS NOT NULL AND version > 0 END)
      );
      CREATE INDEX ai_intake_form ON website_ai_intake_records(form_id);
    `);
  }

  async down(r: QueryRunner): Promise<void> {
    await r.query('DROP TABLE website_ai_intake_records');
  }
}
