import type { MigrationInterface, QueryRunner } from 'typeorm';

export class LimitLanguageInput1796256050000 implements MigrationInterface {
  async up(q: QueryRunner) {
    // 旧长任务仍须能写入结果或过期状态，只检查新提交或改写的原文。
    await q.query(`
      CREATE FUNCTION limit_website_language_input() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF char_length(NEW.input) > 6000 THEN
          RAISE EXCEPTION 'Language input exceeds 6000 characters'
            USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER website_language_input_limit
        BEFORE INSERT OR UPDATE OF input ON website_language_tasks
        FOR EACH ROW EXECUTE FUNCTION limit_website_language_input();
    `);
  }

  async down(q: QueryRunner) {
    await q.query(`
      DROP TRIGGER website_language_input_limit ON website_language_tasks;
      DROP FUNCTION limit_website_language_input();
    `);
  }
}
