import type { BillingKey } from './billing-key';
import { Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
export type Call = {
  userId?: string;
  feature: string;
  step?: string;
  sessionId?: string;
  turnId?: string;
  retry?: number;
  contextTokens?: number;
};
const logger = new Logger('AiUsage');
export const MeterFeature = Reflector.createDecorator<
  'language' | 'check' | 'review' | 'translation' | 'suggestion' | 'tripCard'
>();
export const callContext = new AsyncLocalStorage<Call>();
export async function measured<T extends { usage: unknown }>(
  db: DataSource | undefined,
  model: string,
  context: Call | undefined,
  run: () => Promise<T>,
  key?: BillingKey,
) {
  if (!db || !context) return run();
  const id = randomUUID(),
    start = new Date();
  let outcome = 'failure',
    usage: unknown = null;
  try {
    const result = await run();
    outcome = 'success';
    usage = result.usage;
    return result;
  } catch (e) {
    if (
      e instanceof Error &&
      (e.name === 'TimeoutError' || e.message.includes('超时'))
    )
      outcome = 'timeout';
    throw e;
  } finally {
    const elapsed = Date.now() - start.getTime();
    const save = () =>
      db.query(
        `WITH known AS (
    SELECT id FROM website_ai_keys WHERE provider=$14 AND fingerprint=$15
  ), registered AS (
    INSERT INTO website_ai_keys(provider,fingerprint,suffix)
    SELECT $14,$15,$16 WHERE $14::text IS NOT NULL AND NOT EXISTS(SELECT 1 FROM known)
    ON CONFLICT(provider,fingerprint) DO UPDATE SET suffix=excluded.suffix RETURNING id
  )
  INSERT INTO website_ai_calls(id,started_at,elapsed_ms,user_id,session_id,turn_id,feature,step,model,outcome,retry,usage,context_tokens,key_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,(SELECT id FROM known UNION ALL SELECT id FROM registered)) ON CONFLICT(id) DO NOTHING`,
        [
          id,
          start,
          elapsed,
          context.userId,
          context.sessionId,
          context.turnId,
          context.feature,
          context.step ?? 'generate',
          model,
          outcome,
          context.retry ?? 0,
          usage,
          context.contextTokens,
          key?.provider,
          key?.fingerprint,
          key?.suffix,
        ],
      );
    // A write may have committed before the connection failed. Never retry the provider.
    try {
      await save();
    } catch {
      try {
        await save();
      } catch {
        logger.error({
          message: 'AI 用量补记失败',
          callId: id,
          startedAt: start,
          elapsedMs: elapsed,
          model,
          outcome,
          ...context,
          usage,
        });
      }
    }
  }
}
