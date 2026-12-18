import { MigrationInterface, QueryRunner } from 'typeorm';

export class SoftDeleteWebsiteVehicles1796256057000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(
      'ALTER TABLE website_vehicles ADD COLUMN deleted_at timestamptz',
    );
  }

  async down(q: QueryRunner) {
    await q.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM website_vehicles WHERE deleted_at IS NOT NULL)
        THEN RAISE EXCEPTION 'Soft-deleted vehicles exist'; END IF;
      END $$;
      ALTER TABLE website_vehicles DROP COLUMN deleted_at;
    `);
  }
}
