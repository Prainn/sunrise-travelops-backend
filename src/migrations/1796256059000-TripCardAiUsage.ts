import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TripCardAiUsage1796256059000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      CREATE TABLE trip_card_ai_usage_daily (
        day date PRIMARY KEY,
        input_tokens bigint CHECK (input_tokens >= 0),
        output_tokens bigint CHECK (output_tokens >= 0),
        total_tokens bigint CHECK (total_tokens >= 0),
        cost numeric(24,9) CHECK (cost >= 0)
      );
      UPDATE permissions SET name='查看 AI 服务管理' WHERE code='website:ai-review:list';
      UPDATE permissions SET name='管理 AI 服务配置' WHERE code='website:ai-review:manage';
    `);
  }

  down(): Promise<void> {
    return Promise.reject(
      new Error('Retain trip card usage on application rollback'),
    );
  }
}
