import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddMailSentSync1796256047000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE mail_runtime_settings
        ADD COLUMN sent_sync_enabled boolean NOT NULL DEFAULT true;
      UPDATE mail_runtime_settings SET sent_sync_enabled=false
        WHERE id=1 AND current_database()='travelops_dev';
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE mail_runtime_settings DROP COLUMN sent_sync_enabled',
    );
  }
}
