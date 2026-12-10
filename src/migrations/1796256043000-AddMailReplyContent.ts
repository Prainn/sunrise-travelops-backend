import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddMailReplyContent1796256043000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query('ALTER TABLE mail_messages ADD COLUMN reply_content jsonb');
  }
  async down(q: QueryRunner) {
    await q.query('ALTER TABLE mail_messages DROP COLUMN reply_content');
  }
}
