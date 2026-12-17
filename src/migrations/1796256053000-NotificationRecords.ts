import { MigrationInterface, QueryRunner } from 'typeorm';

export class NotificationRecords1796256053000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      ALTER TABLE feishu_ledger_notifications ADD COLUMN sent_at timestamptz, ADD COLUMN error_code text;
      ALTER TABLE guest_reply_deliveries ADD COLUMN recipient_id uuid REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN created_at timestamptz;
      ALTER TABLE guest_reply_deliveries ALTER COLUMN created_at SET DEFAULT now();
      INSERT INTO permissions(code,name) VALUES ('sys:notification-record:list','查看通知记录');
      INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
        WHERE r.code IN ('ROOT','ADMIN') AND p.code='sys:notification-record:list';
      UPDATE role_menu_configs c SET menu_keys=array_append(c.menu_keys,'notification-records'),version=version+1,updated_at=now()
        FROM roles r WHERE r.id=c.role_id AND r.code IN ('ROOT','ADMIN') AND 'notifications'=ANY(c.menu_keys)
        AND NOT ('notification-records'=ANY(c.menu_keys));
    `);
  }

  async down(q: QueryRunner) {
    await q.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM feishu_ledger_notifications WHERE sent_at IS NOT NULL OR error_code IS NOT NULL)
          OR EXISTS (SELECT 1 FROM guest_reply_deliveries WHERE recipient_id IS NOT NULL OR created_at IS NOT NULL)
          OR EXISTS (SELECT 1 FROM identity_access_settings WHERE settings ?| ARRAY['page:notification-records','sys:notification-record:list'])
        THEN RAISE EXCEPTION 'Preserve notification history and access settings'; END IF;
      END $$;
      UPDATE role_menu_configs SET menu_keys=array_remove(menu_keys,'notification-records'),version=version+1,updated_at=now()
        WHERE 'notification-records'=ANY(menu_keys);
      DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE code='sys:notification-record:list');
      DELETE FROM permissions WHERE code='sys:notification-record:list';
      ALTER TABLE guest_reply_deliveries DROP COLUMN recipient_id, DROP COLUMN created_at;
      ALTER TABLE feishu_ledger_notifications DROP COLUMN sent_at, DROP COLUMN error_code;
    `);
  }
}
