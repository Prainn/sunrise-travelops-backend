import { activateKey, billingKey, providers } from './billing-key';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { isFullAdministrator } from '../auth/account-access';
import type { AuthenticatedUser } from '../auth/auth.types';
import { chatFail } from '../whatsapp/whatsapp.policy';
import { CheckKeyDto, MODELS, Model, ReviewSettingsDto } from './review.dto';
import { DeepSeek, ReviewFailure } from './deepseek';
interface Check {
  fingerprint: string;
  model: Model;
  at: string;
  ok: boolean;
  message: string;
}
export interface Settings {
  version: number;
  enabled: boolean;
  suggestion_enabled: boolean;
  message_translation_enabled: boolean;
  translation_enabled: boolean;
  polish_enabled: boolean;
  model: Model;
  encrypted_key: string | null;
  prompt_version: number;
  prompt: string;
  author: string;
  created_at: Date;
  last_check: Check | null;
}
export function reviewManager(u: AuthenticatedUser) {
  return (
    u.permissions.includes('website:ai-review:list') &&
    (isFullAdministrator(u) ||
      (u.scope === 'website' && u.roles.includes('BUSINESS_MANAGER')))
  );
}
@Injectable()
export class ReviewSettings {
  constructor(
    private readonly db: DataSource,
    private readonly config: ConfigService,
    private readonly provider: DeepSeek,
  ) {}
  billingKey(provider: (typeof providers)[number], key: string) {
    return billingKey(this.config, provider, key);
  }

  async onApplicationBootstrap() {
    for (const provider of providers) {
      const table =
        provider === 'deepseek'
          ? 'website_ai_settings'
          : 'website_assistant_settings';
      await this.db.transaction(async (m) => {
        const [row] = await m.query<Pick<Settings, 'encrypted_key'>[]>(
          `SELECT encrypted_key FROM ${table} WHERE id=1 AND encrypted_key IS NOT NULL
           AND NOT EXISTS(SELECT 1 FROM website_ai_keys WHERE provider=$1 AND active) FOR UPDATE`,
          [provider],
        );
        if (row)
          await activateKey(m, this.billingKey(provider, this.key(row)), true);
      });
    }
  }

  private master() {
    return Buffer.from(
      hkdfSync(
        'sha256',
        this.config.getOrThrow<string>('JWT_SECRET'),
        'sunrise-travelops',
        'ai-review-key-v1',
        32,
      ),
    );
  }
  seal(value: string) {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', this.master(), iv);
    const bytes = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), bytes]
      .map((x) => x.toString('base64'))
      .join('.');
  }
  key(s: Pick<Settings, 'encrypted_key'>) {
    if (!s.encrypted_key) return '';
    const [iv, tag, bytes] = s.encrypted_key
      .split('.')
      .map((x) => Buffer.from(x, 'base64'));
    const cipher = createDecipheriv('aes-256-gcm', this.master(), iv);
    cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(bytes), cipher.final()]).toString();
  }
  private fingerprint(key: string) {
    return createHmac('sha256', this.master()).update(key).digest('hex');
  }
  assertManager(user: AuthenticatedUser, write = false) {
    if (
      !reviewManager(user) ||
      (write &&
        (!isFullAdministrator(user) ||
          !user.permissions.includes('website:ai-review:manage')))
    )
      chatFail('AUTH_FORBIDDEN', '无 AI 服务管理权限', 403);
  }
  async current(m = this.db.manager, lock: '' | 'share' | 'update' = '') {
    const [s] = await m.query<Settings[]>(
      'SELECT s.*,p.prompt,p.author,p.created_at FROM website_ai_settings s JOIN website_ai_prompts p ON p.version=s.prompt_version WHERE s.id=1' +
        (lock ? ' FOR ' + lock.toUpperCase() + ' OF s' : ''),
    );
    return s;
  }
  async view(user: AuthenticatedUser, m?: EntityManager) {
    this.assertManager(user);
    const s = await this.current(m),
      key = this.key(s),
      check = s.last_check;
    return {
      version: s.version,
      enabled: s.enabled,
      suggestionEnabled: s.suggestion_enabled,
      messageTranslationEnabled: s.message_translation_enabled,
      translationEnabled: s.translation_enabled,
      polishEnabled: s.polish_enabled,
      model: s.model,
      models: MODELS,
      hasKey: Boolean(key),
      maskedKey: key ? '••••' + key.slice(-4) : null,
      prompt: s.prompt,
      promptVersion: s.prompt_version,
      promptAuthor: s.author,
      promptPublishedAt: s.created_at,
      canManage:
        isFullAdministrator(user) &&
        user.permissions.includes('website:ai-review:manage'),
      lastCheck: check
        ? {
            at: check.at,
            model: check.model,
            ok: check.ok,
            message: check.message,
            matchesSaved:
              check.model === s.model &&
              check.fingerprint === this.fingerprint(key),
          }
        : null,
    };
  }
  async save(input: ReviewSettingsDto, user: AuthenticatedUser) {
    this.assertManager(user, true);
    return this.db.transaction(async (m) => {
      const s = await this.current(m, 'update');
      if (s.version !== input.version)
        chatFail('CONFLICT', '配置已更新，请刷新', 409);
      if (
        (input.enabled ||
          input.translationEnabled ||
          input.polishEnabled ||
          input.suggestionEnabled ||
          input.messageTranslationEnabled) &&
        !input.apiKey &&
        !s.encrypted_key
      )
        chatFail('VALIDATION_ERROR', '启用前请配置 API Key', 400);
      let version = s.prompt_version;
      if (s.prompt !== input.prompt.trim()) {
        version++;
        await m.query(
          'INSERT INTO website_ai_prompts(version,prompt,author) VALUES($1,$2,$3)',
          [version, input.prompt.trim(), user.nickname],
        );
      }
      await m.query(
        'UPDATE website_ai_settings SET version=version+1,enabled=$1,model=$2,encrypted_key=$3,prompt_version=$4,translation_enabled=$5,polish_enabled=$6,suggestion_enabled=$7,message_translation_enabled=$8 WHERE id=1',
        [
          input.enabled,
          input.model,
          input.apiKey ? this.seal(input.apiKey) : s.encrypted_key,
          version,
          input.translationEnabled,
          input.polishEnabled,
          input.suggestionEnabled,
          input.messageTranslationEnabled,
        ],
      );
      if (input.apiKey)
        await activateKey(m, this.billingKey('deepseek', input.apiKey));
      return this.view(user, m);
    });
  }
  async check(input: CheckKeyDto, user: AuthenticatedUser) {
    this.assertManager(user, true);
    const s = await this.current(),
      key = input.apiKey || this.key(s);
    if (!key) chatFail('VALIDATION_ERROR', '请先填写 API Key', 400);
    let ok = false;
    let message: string;
    try {
      const result = await this.provider.complete(
        key,
        input.model,
        'Reply OK.',
        'Connectivity check',
        true,
      );
      ok = Boolean(result.content?.trim());
      message = ok ? '连接成功，当前模型可用' : '模型未返回有效内容';
    } catch (e) {
      message = e instanceof ReviewFailure ? e.message : '连通性检查失败';
    }
    const check = {
      ok,
      message,
      model: input.model,
      at: new Date().toISOString(),
      fingerprint: this.fingerprint(key),
    };
    await this.db.query(
      'UPDATE website_ai_settings SET last_check=$1 WHERE id=1',
      [JSON.stringify(check)],
    );
    return (await this.view(user)).lastCheck;
  }
}
