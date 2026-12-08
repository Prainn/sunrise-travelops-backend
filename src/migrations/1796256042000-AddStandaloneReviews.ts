import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddStandaloneReviews1796256042000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      ALTER TABLE website_ai_reviews
        ALTER COLUMN itinerary_id DROP NOT NULL, ALTER COLUMN inquiry_id DROP NOT NULL,
        ALTER COLUMN inquiry_code DROP NOT NULL, ALTER COLUMN version DROP NOT NULL,
        ALTER COLUMN inquiry_version DROP NOT NULL, ADD COLUMN standalone_identity_id uuid,
        ADD COLUMN standalone_request_id uuid,
        ADD CONSTRAINT website_ai_review_origin CHECK (
          num_nonnulls(itinerary_id,inquiry_id,inquiry_code,version,inquiry_version)=5 AND
          num_nonnulls(standalone_identity_id,standalone_request_id)=0 OR
          num_nonnulls(itinerary_id,inquiry_id,inquiry_code,version,inquiry_version)=0 AND
          num_nonnulls(standalone_identity_id,standalone_request_id)=2
        ),
        ADD UNIQUE (standalone_identity_id,standalone_request_id);
      CREATE INDEX website_ai_personal_records ON website_ai_reviews(standalone_identity_id,created_at DESC,id DESC)
        WHERE standalone_identity_id IS NOT NULL;
      INSERT INTO permissions(code,name) VALUES ('website:ai-review:submit','提交和查看本人的独立站 AI 审查');
      INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
        WHERE r.code IN ('ROOT','BUSINESS_MANAGER','COORDINATOR') AND p.code='website:ai-review:submit' ON CONFLICT DO NOTHING;
      UPDATE role_menu_configs c SET menu_keys=array_append(menu_keys,'website-ai-review'),version=version+1 FROM roles r
        WHERE r.id=c.role_id AND r.code IN ('ROOT','BUSINESS_MANAGER','COORDINATOR') AND NOT ('website-ai-review'=ANY(menu_keys));
    `);
  }
  down(): Promise<void> {
    return Promise.reject(
      new Error('Retain standalone reviews on application rollback'),
    );
  }
}
