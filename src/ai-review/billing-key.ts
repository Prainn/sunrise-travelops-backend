import { createHmac } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import type { EntityManager } from 'typeorm';

export const providers = ['deepseek', 'bailian'] as const;
type Provider = (typeof providers)[number];

export function billingKey(
  config: ConfigService,
  provider: Provider,
  key: string,
) {
  const fingerprint = createHmac(
    'sha256',
    config.getOrThrow<string>('JWT_SECRET'),
  )
    .update('ai-billing-v1:' + provider + ':')
    .update(key)
    .digest('hex');
  return { provider, fingerprint, suffix: Array.from(key).slice(-4).join('') };
}
export type BillingKey = ReturnType<typeof billingKey>;

// The settings row is locked by the caller. A probe or in-flight request can
// register the same key, but only a settings transaction may activate it.
export async function activateKey(
  m: EntityManager,
  key: BillingKey,
  initial = false,
) {
  const { provider, fingerprint, suffix } = key;
  await m.query(
    'UPDATE website_ai_keys SET active=false WHERE provider=$1 AND active AND fingerprint<>$2',
    [provider, fingerprint],
  );
  await m.query(
    `WITH activation AS (
    SELECT CASE WHEN NOT $4::boolean THEN clock_timestamp()
      WHEN current_database()='travelops_prod' AND $1='deepseek'
        AND (SELECT version FROM website_ai_settings WHERE id=1)=8
      THEN (SELECT max(time) FROM operation_logs WHERE category='ai' AND action='修改 AI 服务设置'
        AND success AND time=timestamptz '2026-12-29 14:16:03.970+08') END AS at
  )
  INSERT INTO website_ai_keys(provider,fingerprint,suffix,active,activated_at,inferred_from)
  SELECT $1,$2,$3,true,at,CASE WHEN $4 THEN at END FROM activation
  ON CONFLICT(provider,fingerprint) DO UPDATE SET active=true,activated_at=excluded.activated_at
  WHERE NOT website_ai_keys.active`,
    [provider, fingerprint, suffix, initial],
  );
}
