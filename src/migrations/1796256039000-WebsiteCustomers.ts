import { MigrationInterface, QueryRunner } from 'typeorm';

export class WebsiteCustomers1796256039000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      CREATE TABLE website_customers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL DEFAULT '',
        preferences text NOT NULL DEFAULT '', version integer NOT NULL DEFAULT 1
      );
      ALTER TABLE tours ADD COLUMN website_customer_id uuid REFERENCES website_customers(id),
        ADD CONSTRAINT website_customer_unit CHECK (website_customer_id IS NULL OR business_unit='website');
      CREATE INDEX tours_website_customer ON tours(website_customer_id,created_at DESC,id DESC)
        WHERE website_customer_id IS NOT NULL;
      CREATE TABLE website_customer_followers (
        customer_id uuid NOT NULL REFERENCES website_customers(id), user_id uuid NOT NULL REFERENCES users(id),
        PRIMARY KEY(customer_id,user_id)
      );
      CREATE TABLE website_customer_source_choices (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES website_customers(id),
        mail_id uuid REFERENCES mail_messages(id), chat_id uuid REFERENCES whatsapp_conversations(id),
        included boolean NOT NULL, CHECK(num_nonnulls(mail_id,chat_id)=1),
        UNIQUE NULLS NOT DISTINCT(customer_id,mail_id,chat_id)
      );
      CREATE VIEW website_customer_bookings AS
        SELECT t.id tour_id,t.website_customer_id customer_id, t.direct_ledger_id,
          coalesce(CASE WHEN t.source_module='website' THEN t.inquiry_id END,l.website_inquiry_id) inquiry_id
        FROM tours t LEFT JOIN direct_ledgers l ON l.id=t.direct_ledger_id WHERE t.business_unit='website';
      CREATE VIEW website_customer_sources AS
        WITH inferred AS (
          SELECT b.customer_id,original.id mail_id,NULL::uuid chat_id
          FROM website_customer_bookings b JOIN mail_threads m ON m.inquiry_id=b.inquiry_id
          JOIN LATERAL (SELECT msg.id FROM mail_messages msg WHERE msg.thread_id=m.id AND msg.direction='inbound'
            AND (msg.id=m.source_message_id OR (m.source_message_id IS NULL AND NOT EXISTS (SELECT FROM mail_messages other WHERE other.thread_id=m.id AND other.direction='inbound' AND other.id<>msg.id)))
            ORDER BY msg.occurred_at,msg.id LIMIT 1) original ON true
          UNION
          SELECT b.customer_id,NULL,c.id FROM website_customer_bookings b JOIN whatsapp_conversations c ON c.inquiry_id=b.inquiry_id
        )
        SELECT customer_id,mail_id,chat_id FROM website_customer_source_choices WHERE included
        UNION
        SELECT i.* FROM inferred i WHERE i.customer_id IS NOT NULL AND NOT EXISTS (
          SELECT FROM website_customer_source_choices o WHERE o.customer_id=i.customer_id
          AND o.mail_id IS NOT DISTINCT FROM i.mail_id AND o.chat_id IS NOT DISTINCT FROM i.chat_id);
      CREATE VIEW website_customer_replies AS
        SELECT DISTINCT s.customer_id,r.id,r.occurred_at,r.actor_id FROM website_customer_sources s
          JOIN mail_messages m ON m.id=s.mail_id JOIN mail_messages r ON r.thread_id=m.thread_id
          WHERE r.direction='outbound' AND r.state='sent' AND r.actor_id IS NOT NULL AND r.original_id IS NOT NULL
        UNION ALL
        SELECT s.customer_id,r.id,r.occurred_at,r.actor_id FROM website_customer_sources s
          JOIN whatsapp_messages r ON r.conversation_id=s.chat_id
          WHERE r.direction='outbound' AND r.status IN ('sent','delivered','read') AND r.actor_id IS NOT NULL AND r.kind NOT IN ('reaction','read');
      CREATE VIEW website_customer_keys AS
        SELECT s.customer_id, 'wa:'||c.contact_id AS identity FROM website_customer_sources s JOIN whatsapp_conversations c ON c.id=s.chat_id
        UNION
        SELECT s.customer_id, 'email:'||lower(trim(coalesce(nullif(m.reply_to->0->>'email',''),m.sender->>'email')))
          FROM website_customer_sources s JOIN mail_messages m ON m.id=s.mail_id
        UNION
        SELECT b.customer_id,'email:'||lower(trim(i.contact_info)) FROM website_customer_bookings b
          JOIN website_inquiries i ON i.id=b.inquiry_id AND i.business_unit='website'
          WHERE b.customer_id IS NOT NULL AND lower(i.contact_channel) IN ('email','电子邮件')
            AND trim(i.contact_info) ~ '^[^@[:space:],;<>]+@[^@[:space:],;<>]+$';
      CREATE FUNCTION website_customer_enroll() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE inquiry uuid; display_name text; identities text[]; k text; matches uuid[]; prior uuid;
      BEGIN
        IF NEW.source_module='website' THEN inquiry:=NEW.inquiry_id;
        ELSIF NEW.direct_ledger_id IS NOT NULL THEN
          SELECT website_inquiry_id INTO inquiry FROM direct_ledgers WHERE id=NEW.direct_ledger_id;
        END IF;
        SELECT customer_name INTO display_name FROM website_inquiries WHERE id=inquiry AND business_unit='website';
        display_name:=coalesce(nullif(trim(NEW.contact_name),''),nullif(trim(display_name),''));
        SELECT array_agg(DISTINCT key ORDER BY key) INTO identities FROM (
          SELECT 'wa:'||contact_id AS key FROM whatsapp_conversations WHERE inquiry_id=inquiry
          UNION ALL SELECT 'email:'||lower(trim(i.contact_info)) FROM website_inquiries i WHERE i.id=inquiry
            AND lower(i.contact_channel) IN ('email','电子邮件') AND trim(i.contact_info) ~ '^[^@[:space:],;<>]+@[^@[:space:],;<>]+$'
          UNION ALL SELECT 'email:'||lower(trim(coalesce(nullif(m.reply_to->0->>'email',''),m.sender->>'email')))
            FROM mail_threads t JOIN LATERAL (SELECT msg.sender,msg.reply_to FROM mail_messages msg
              WHERE msg.thread_id=t.id AND msg.direction='inbound' AND (msg.id=t.source_message_id OR (t.source_message_id IS NULL AND NOT EXISTS (SELECT FROM mail_messages other WHERE other.thread_id=t.id AND other.direction='inbound' AND other.id<>msg.id)))
              ORDER BY occurred_at,id LIMIT 1) m ON true WHERE t.inquiry_id=inquiry
        ) keys WHERE key IS NOT NULL;
        FOREACH k IN ARRAY coalesce(identities,'{}') LOOP
          PERFORM pg_advisory_xact_lock(hashtextextended('website_customer:'||k,0));
        END LOOP;
        IF NEW.website_customer_id IS NOT NULL AND EXISTS (
          SELECT FROM website_customer_sources s
          LEFT JOIN mail_messages msg ON msg.id=s.mail_id LEFT JOIN mail_threads mt ON mt.id=msg.thread_id
          LEFT JOIN whatsapp_conversations wc ON wc.id=s.chat_id
          WHERE s.customer_id<>NEW.website_customer_id AND (mt.inquiry_id=inquiry OR wc.inquiry_id=inquiry)
        ) THEN RAISE EXCEPTION 'Source belongs to another customer' USING ERRCODE='P7402'; END IF;
        IF NEW.website_customer_id IS NULL THEN
          SELECT b.customer_id INTO prior FROM website_customer_bookings b JOIN tours t ON t.id=b.tour_id
            WHERE b.customer_id IS NOT NULL AND (b.inquiry_id=inquiry OR b.direct_ledger_id=NEW.direct_ledger_id)
            ORDER BY t.created_at DESC,t.id DESC LIMIT 1;
          SELECT array_agg(DISTINCT customer_id) INTO matches FROM website_customer_keys WHERE identity=ANY(identities);
          IF prior IS NULL AND (cardinality(matches)>1 OR
            (cardinality(matches)=1 AND display_name IS NOT NULL AND NOT EXISTS (
              SELECT FROM website_customer_keys k WHERE k.customer_id=matches[1] AND k.identity=ANY(identities) AND k.identity LIKE 'wa:%') AND EXISTS (
              SELECT FROM website_customers c WHERE c.id=matches[1] AND c.name<>'' AND lower(trim(c.name))<>lower(display_name)))) THEN
            IF current_setting('travelops.customer_selection',true)='enabled' THEN RAISE EXCEPTION 'Customer choice required' USING ERRCODE='P7401'; END IF;
            matches:=NULL;
          END IF;
          NEW.website_customer_id:=coalesce(prior,CASE WHEN cardinality(matches)=1 THEN matches[1] END);
        END IF;
        IF NEW.website_customer_id IS NULL THEN
          INSERT INTO website_customers(name) VALUES (coalesce(display_name,'')) RETURNING id INTO NEW.website_customer_id;
        ELSIF display_name IS NOT NULL THEN
          UPDATE website_customers SET name=display_name WHERE id=NEW.website_customer_id AND name='';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER website_customer_on_booking BEFORE INSERT OR UPDATE OF website_customer_id ON tours
        FOR EACH ROW WHEN (NEW.business_unit='website') EXECUTE FUNCTION website_customer_enroll();
      CREATE FUNCTION website_customer_remember_team() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO website_customer_followers(customer_id,user_id)
          SELECT NEW.website_customer_id,v FROM unnest(ARRAY[NEW.operator_id,NEW.collect_coordinator_id]) v
          WHERE v IS NOT NULL ON CONFLICT DO NOTHING;
        RETURN NEW;
      END $$;
      CREATE TRIGGER website_customer_team AFTER INSERT OR UPDATE OF website_customer_id,operator_id,collect_coordinator_id ON tours
        FOR EACH ROW WHEN (NEW.website_customer_id IS NOT NULL) EXECUTE FUNCTION website_customer_remember_team();
      DO $$ DECLARE booking uuid; BEGIN
        FOR booking IN SELECT id FROM tours WHERE business_unit='website' AND status='active' ORDER BY created_at,id LOOP
          UPDATE tours SET website_customer_id=NULL WHERE id=booking;
        END LOOP;
      END $$;
      INSERT INTO permissions(code,name) VALUES ('website:customer:list','查看独立站客户'),('website:customer:update','维护独立站客户');
      INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
        WHERE r.code IN ('ROOT','BUSINESS_MANAGER','COORDINATOR') AND p.code IN ('website:customer:list','website:customer:update') ON CONFLICT DO NOTHING;
      UPDATE role_menu_configs c SET menu_keys=array_append(menu_keys,'website-customers'),version=version+1
        FROM roles r WHERE r.id=c.role_id AND r.code IN ('ROOT','BUSINESS_MANAGER','COORDINATOR') AND NOT ('website-customers'=ANY(menu_keys));
    `);
  }
  down(): Promise<void> {
    return Promise.reject(
      new Error(
        'Retain customer profiles and booking links on application rollback',
      ),
    );
  }
}
