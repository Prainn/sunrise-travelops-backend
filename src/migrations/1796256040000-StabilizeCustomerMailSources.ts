import { MigrationInterface, QueryRunner } from 'typeorm';

export class StabilizeCustomerMailSources1796256040000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      CREATE OR REPLACE VIEW website_customer_sources AS
        WITH inferred AS (
          SELECT b.customer_id,original.id mail_id,NULL::uuid chat_id
          FROM website_customer_bookings b JOIN mail_threads m ON m.inquiry_id=b.inquiry_id
          JOIN LATERAL (SELECT msg.id FROM mail_messages msg WHERE msg.thread_id=m.id AND msg.direction='inbound'
            AND (m.source_message_id IS NULL OR msg.id=m.source_message_id)
            ORDER BY msg.occurred_at,msg.id LIMIT 1) original ON true
          UNION
          SELECT b.customer_id,NULL,c.id FROM website_customer_bookings b JOIN whatsapp_conversations c ON c.inquiry_id=b.inquiry_id
        )
        SELECT customer_id,mail_id,chat_id FROM website_customer_source_choices WHERE included
        UNION
        SELECT i.* FROM inferred i WHERE i.customer_id IS NOT NULL AND NOT EXISTS (
          SELECT FROM website_customer_source_choices o WHERE o.customer_id=i.customer_id
          AND o.mail_id IS NOT DISTINCT FROM i.mail_id AND o.chat_id IS NOT DISTINCT FROM i.chat_id);
    `);
  }
  down(): Promise<void> {
    return Promise.reject(
      new Error('Retain customer source links on application rollback'),
    );
  }
}
