import type { MigrationInterface, QueryRunner } from 'typeorm';

export class KnowledgeCandidateStates1796256064000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      ALTER TABLE website_kb_candidates DROP CONSTRAINT website_kb_candidates_state_check;
      ALTER TABLE website_kb_candidates ADD CONSTRAINT website_kb_candidates_state_check
        CHECK (state IN ('pending','ignored','saved','drafted','split','legacy_ignored','removed'));

      -- The old replace action inserted successors with the same transaction time.
      -- A later save changes their updated_at. Keep ambiguous originals out of review
      -- without deleting them or comparing titles, kinds or content.
      UPDATE website_kb_candidates c SET state='legacy_ignored'
      WHERE c.state='ignored' AND EXISTS (
        SELECT 1 FROM website_kb_candidates other
        WHERE other.part_id=c.part_id AND other.id<>c.id AND other.updated_at>=c.updated_at
      );

      UPDATE website_kb_candidates c SET state='drafted'
      WHERE c.state='saved' AND EXISTS (
        SELECT 1 FROM website_kb_entries e WHERE e.id=c.result_id
      );
    `);
  }

  down(): Promise<void> {
    return Promise.reject(
      new Error(
        'Preserve knowledge candidate decisions on application rollback',
      ),
    );
  }
}
