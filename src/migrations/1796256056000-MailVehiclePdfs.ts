import { MigrationInterface, QueryRunner } from 'typeorm';

export class MailVehiclePdfs1796256056000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      CREATE TABLE mail_vehicle_pdfs (
        id uuid PRIMARY KEY,
        environment text NOT NULL CHECK (environment IN ('dev','prod')),
        vehicle_id uuid NOT NULL REFERENCES website_vehicles(id),
        content_version text NOT NULL CHECK (content_version ~ '^[a-f0-9]{64}$'),
        file_name text NOT NULL,
        size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 20971520),
        object_key text NOT NULL CHECK (object_key='private/' || environment || '/email/' || vehicle_id || '/' || id || '.bin'),
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE(environment,vehicle_id,content_version)
      );
      ALTER TABLE mail_attachments ADD COLUMN vehicle_pdf_id uuid REFERENCES mail_vehicle_pdfs(id),
        ADD CONSTRAINT mail_vehicle_pdf_reference CHECK (vehicle_pdf_id IS NULL OR (object_key IS NULL AND provider_id IS NULL));
      CREATE UNIQUE INDEX mail_draft_vehicle_pdf ON mail_attachments(message_id,vehicle_pdf_id)
        WHERE vehicle_pdf_id IS NOT NULL AND removed_at IS NULL;
    `);
  }
  async down(q: QueryRunner) {
    await q.query(`
      DO $$ BEGIN
        IF EXISTS(SELECT 1 FROM mail_vehicle_pdfs)
        THEN RAISE EXCEPTION 'Vehicle PDFs exist'; END IF;
      END $$;
      ALTER TABLE mail_attachments DROP COLUMN vehicle_pdf_id;
      DROP TABLE mail_vehicle_pdfs;
    `);
  }
}
