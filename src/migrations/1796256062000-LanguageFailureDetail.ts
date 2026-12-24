import type { MigrationInterface, QueryRunner } from 'typeorm';

export class LanguageFailureDetail1796256062000 implements MigrationInterface {
  async up(q: QueryRunner) {
    // JSON 保留异常回复中转义的空字符，避免诊断信息导致失败状态无法写入。
    await q.query(`
      ALTER TABLE website_language_tasks ADD COLUMN failure_detail json
        CHECK (status <> 'completed' OR failure_detail IS NULL)
    `);
  }

  down(): Promise<void> {
    return Promise.reject(
      new Error('Retain language failure details on application rollback'),
    );
  }
}
