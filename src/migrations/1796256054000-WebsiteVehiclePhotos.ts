import { MigrationInterface, QueryRunner } from 'typeorm';

export class WebsiteVehiclePhotos1796256054000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      CREATE TABLE website_vehicle_photos (
        asset_id uuid PRIMARY KEY REFERENCES oss_resources(id) ON DELETE CASCADE,
        transport_id uuid NOT NULL REFERENCES resource_transports(id),
        position smallint CHECK(position BETWEEN 1 AND 10),
        description varchar(160) NOT NULL DEFAULT '' CHECK(length(description)-length(replace(description,chr(10),''))<=2),
        updated_by uuid NOT NULL REFERENCES users(id),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE(transport_id,position)
      );
      CREATE INDEX whatsapp_vehicle_assets ON whatsapp_messages USING gin ((attachment->'vehicleAssetIds')) WHERE kind='carousel';
    `);
  }
  async down(q: QueryRunner) {
    await q.query(`
      DO $$ BEGIN
        IF EXISTS(SELECT 1 FROM website_vehicle_photos) OR EXISTS(SELECT 1 FROM whatsapp_messages WHERE kind='carousel')
        THEN RAISE EXCEPTION 'Vehicle photos or messages exist'; END IF;
      END $$;
      DROP INDEX whatsapp_vehicle_assets;
      DROP TABLE website_vehicle_photos;
    `);
  }
}
