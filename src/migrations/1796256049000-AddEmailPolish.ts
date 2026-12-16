import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddEmailPolish1796256049000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      ALTER TABLE website_language_tasks
        DROP CONSTRAINT website_language_tasks_mode_check,
        ADD CONSTRAINT website_language_tasks_mode_check
          CHECK (mode IN ('translate','polish','email'));
    `);
  }

  async down(q: QueryRunner) {
    // Revalidation refuses rollback if any email history would become invalid.
    await q.query(`
      ALTER TABLE website_language_tasks
        DROP CONSTRAINT website_language_tasks_mode_check,
        ADD CONSTRAINT website_language_tasks_mode_check
          CHECK (mode IN ('translate','polish'));
    `);
  }
}
