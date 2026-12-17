import type { MigrationInterface, QueryRunner } from 'typeorm';

export class RemoveGuideTimeSource1796256052000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    // Equal historical timestamps still represent one service day.
    await q.query(`ALTER TABLE tour_guide_services
      DROP CONSTRAINT chk_tour_guide_service_time,
      DROP COLUMN time_source,
      ADD CONSTRAINT chk_tour_guide_service_time CHECK (service_start_at <= service_end_at)`);
  }

  down(): Promise<void> {
    throw new Error(
      'Restore the pre-migration backup to recover guide time sources',
    );
  }
}
