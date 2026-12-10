import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddMailThreadArchive1796256044000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(
      'ALTER TABLE mail_threads ADD COLUMN archived boolean NOT NULL DEFAULT false',
    );
  }

  async down(q: QueryRunner) {
    await q.query('ALTER TABLE mail_threads DROP COLUMN archived');
  }
}
