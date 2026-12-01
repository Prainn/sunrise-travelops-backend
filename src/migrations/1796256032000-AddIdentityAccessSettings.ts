import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddIdentityAccessSettings1796256032000 implements MigrationInterface {
  async up(r: QueryRunner) {
    await r.query(`
      CREATE TABLE identity_access_settings (
        identity_id uuid PRIMARY KEY REFERENCES user_identities(id) ON DELETE CASCADE,
        version integer NOT NULL CHECK (version > 0),
        settings jsonb NOT NULL
      );
      ALTER TABLE whatsapp_messages ADD COLUMN sender_permission_override boolean;
      ALTER TABLE auth_account_sessions ADD COLUMN access_settings jsonb NOT NULL DEFAULT '{}';
    `);
  }

  async down(r: QueryRunner) {
    await r.query(
      'ALTER TABLE whatsapp_messages DROP COLUMN sender_permission_override',
    );
    await r.query(
      'ALTER TABLE auth_account_sessions DROP COLUMN access_settings',
    );
    await r.query('DROP TABLE identity_access_settings');
  }
}
