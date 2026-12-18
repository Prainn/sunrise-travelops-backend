import { MigrationInterface, QueryRunner } from 'typeorm';

export class IndependentWebsiteVehicles1796256055000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      CREATE TABLE website_vehicles (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        code varchar(50) UNIQUE NOT NULL DEFAULT next_business_code('WVE'),
        name varchar(150) NOT NULL CHECK (btrim(name) <> ''),
        service_level varchar(20) NOT NULL CHECK (service_level IN ('standard','vip')),
        seats integer NOT NULL CHECK (seats > 0),
        unit varchar(100) NOT NULL CHECK (btrim(unit) <> ''),
        phone varchar(50) NOT NULL DEFAULT '',
        remark text NOT NULL DEFAULT '',
        status varchar(20) NOT NULL CHECK (status IN ('enabled','disabled')),
        created_by uuid NOT NULL REFERENCES users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_by uuid NOT NULL REFERENCES users(id),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      LOCK TABLE website_vehicle_photos IN ACCESS EXCLUSIVE MODE;
      INSERT INTO website_vehicles(id,code,name,service_level,seats,unit,phone,remark,status,created_by,updated_by)
        SELECT t.id,t.code,t.name,t.service_level,t.seats,t.unit,t.phone,t.remark,
          CASE WHEN t.deleted_at IS NULL THEN t.status ELSE 'disabled' END,p.updated_by,p.updated_by
        FROM resource_transports t JOIN LATERAL (
          SELECT updated_by FROM website_vehicle_photos
          WHERE transport_id=t.id AND position IS NOT NULL ORDER BY updated_at DESC,position LIMIT 1
        ) p ON true;
      ALTER TABLE website_vehicle_photos DROP CONSTRAINT website_vehicle_photos_transport_id_fkey,
        ALTER COLUMN transport_id DROP NOT NULL;
      ALTER TABLE website_vehicle_photos RENAME COLUMN transport_id TO vehicle_id;
      UPDATE website_vehicle_photos SET vehicle_id=NULL WHERE position IS NULL;
      ALTER TABLE website_vehicle_photos
        ADD FOREIGN KEY (vehicle_id) REFERENCES website_vehicles(id),
        ADD CONSTRAINT website_vehicle_photos_bound CHECK (position IS NULL OR vehicle_id IS NOT NULL);
    `);
  }

  async down(q: QueryRunner) {
    await q.query(`
      DO $$ BEGIN
        IF EXISTS(SELECT 1 FROM website_vehicles) OR EXISTS(SELECT 1 FROM website_vehicle_photos)
        THEN RAISE EXCEPTION 'Website vehicles or photos exist'; END IF;
      END $$;
      ALTER TABLE website_vehicle_photos DROP CONSTRAINT website_vehicle_photos_vehicle_id_fkey,
        DROP CONSTRAINT website_vehicle_photos_bound, ALTER COLUMN vehicle_id SET NOT NULL;
      ALTER TABLE website_vehicle_photos RENAME COLUMN vehicle_id TO transport_id;
      ALTER TABLE website_vehicle_photos ADD FOREIGN KEY (transport_id) REFERENCES resource_transports(id);
      DROP TABLE website_vehicles;
    `);
  }
}
