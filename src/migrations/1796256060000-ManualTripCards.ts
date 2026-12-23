import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ManualTripCards1796256060000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      CREATE SEQUENCE manual_card_number START 100001;
      ALTER TABLE trip_cards
        ALTER COLUMN inquiry_id DROP NOT NULL,
        ALTER COLUMN itinerary_id DROP NOT NULL,
        ADD COLUMN manual_code text UNIQUE,
        ADD COLUMN manual_request uuid,
        ADD COLUMN manual_customer varchar(150),
        ADD COLUMN manual_pax integer,
        ADD COLUMN manual_owner uuid REFERENCES users(id),
        ADD COLUMN manual_operator uuid REFERENCES users(id),
        ADD UNIQUE (confirmed_by,manual_request),
        ADD CONSTRAINT trip_card_source_check CHECK (
          (inquiry_id IS NOT NULL AND itinerary_id IS NOT NULL AND
           num_nonnulls(manual_code,manual_request,manual_customer,manual_pax,manual_owner,manual_operator)=0)
          OR (inquiry_id IS NULL AND itinerary_id IS NULL AND manual_code IS NOT NULL AND
              manual_request IS NOT NULL AND manual_owner IS NOT NULL AND
              manual_customer IS NOT NULL AND btrim(manual_customer)<>'' AND
              manual_pax IS NOT NULL AND manual_pax BETWEEN 1 AND 500)
        );
      CREATE VIEW trip_card_sources AS
        SELECT c.id AS card_id, i.code AS inquiry_code, i.code, i.customer_name,
          t.title,t.duration,t.pax,o.owner_id,o.operator_id,
          i.status NOT IN ('lost','archived') AS active
        FROM trip_cards c JOIN trip_card_owners o ON o.inquiry_id=c.inquiry_id
        JOIN website_inquiries i ON i.id=c.inquiry_id
        JOIN website_itineraries t ON t.id=c.itinerary_id AND t.inquiry_id=i.id
        UNION ALL
        SELECT c.id,NULL,c.manual_code,c.manual_customer,c.draft->'content'->>'title',
          jsonb_array_length(c.draft->'content'->'days'),c.manual_pax,c.manual_owner,c.manual_operator,true
        FROM trip_cards c WHERE c.inquiry_id IS NULL;
    `);
  }
  down(): Promise<void> {
    return Promise.reject(
      new Error('Preserve independently created trip cards'),
    );
  }
}
