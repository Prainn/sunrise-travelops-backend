import { MigrationInterface, QueryRunner } from 'typeorm';

export class DropLegacyAgencyCountry1796256035000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      DO $$
      BEGIN
        LOCK TABLE resource_agencies IN ACCESS EXCLUSIVE MODE;
        IF EXISTS (
          SELECT 1 FROM resource_agencies
          WHERE deleted_at IS NULL
            AND country_item_id IS NULL
            AND btrim(country_or_region) <> ''
        ) THEN
          RAISE EXCEPTION 'Resolve unlinked agencies with legacy country text before dropping the column';
        END IF;

        ALTER TABLE resource_agencies DROP COLUMN country_or_region;
      END $$;
    `);
  }

  down(): Promise<void> {
    return Promise.reject(
      new Error(
        'Restore the pre-migration backup to recover legacy agency country text',
      ),
    );
  }
}
