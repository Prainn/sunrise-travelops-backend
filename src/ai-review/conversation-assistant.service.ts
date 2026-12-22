import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import type { AuthenticatedUser } from '../auth/auth.types';
import { chatFail, chatPermission } from '../whatsapp/whatsapp.policy';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { ReviewSettings, Settings } from './review-settings.service';
import { BusinessException } from '../common/exceptions/business.exception';
import {
  checkNumberReview,
  numberReviewPrompt,
  NumberMismatch,
} from './language-output';
import { DeepSeek, languageUsage, ReviewFailure } from './deepseek';
import {
  suggestionOutput,
  suggestionPrompt,
  translationOutput,
  translationPrompt,
} from './conversation-output';

type Translation = { target: 'zh' | 'en'; translation: string };
type Feature = 'suggestion' | 'translation';

type Complete = (
  system: string,
  input: string,
  mode: Feature | 'language-review',
) => Promise<string | undefined>;

async function reviewTranslation(
  complete: Complete,
  source: string,
  result: string,
  target: Translation['target'],
) {
  const review = await complete(
    numberReviewPrompt('translate', target === 'zh' ? 'en' : 'zh'),
    JSON.stringify({ source, result }),
    'language-review',
  );
  checkNumberReview(result, review);
}

const SUGGESTION_WINDOW_MS = 60_000;
const MAX_SUGGESTIONS = 20;
const MAX_EMPTY_SUGGESTIONS = 6;
type PredictionAttempt = {
  at: number;
  emptyKey?: string;
  preview?: ReturnType<typeof suggestionOutput>;
};

@Injectable()
export class ConversationAssistant {
  constructor(
    private readonly db: DataSource,
    private readonly settings: ReviewSettings,
    private readonly provider: DeepSeek,
    private readonly whatsapp: WhatsappService,
  ) {}
  private readonly pending = new Set<string>();
  private readonly attempts = new Map<string, PredictionAttempt[]>();
  private readonly translations = new Map<
    string,
    Promise<(Translation & { cached: boolean }) | null>
  >();

  private async personal(user: AuthenticatedUser) {
    const [row] = await this.db.query<{ enabled: boolean }[]>(
      'SELECT enabled FROM whatsapp_suggestion_preferences WHERE identity_id=$1',
      [user.identityId],
    );
    return row?.enabled ?? false;
  }
  async preferences(user: AuthenticatedUser) {
    chatPermission(user);
    const [s, enabled] = await Promise.all([
      this.settings.current(),
      this.personal(user),
    ]);
    return {
      enabled,
      suggestionAvailable:
        !!s.encrypted_key &&
        s.suggestion_enabled &&
        user.permissions.includes('whatsapp:message:send'),
      translationAvailable: !!s.encrypted_key && s.message_translation_enabled,
    };
  }
  async savePreference(enabled: boolean, user: AuthenticatedUser) {
    chatPermission(user);
    chatPermission(user, 'whatsapp:message:send');
    await this.db.query(
      'INSERT INTO whatsapp_suggestion_preferences(identity_id,enabled) VALUES($1,$2) ON CONFLICT(identity_id) DO UPDATE SET enabled=excluded.enabled',
      [user.identityId, enabled],
    );
    return this.preferences(user);
  }

  private async generate<T>(
    manager: EntityManager,
    s: Settings,
    feature: Feature,
    run: (complete: Complete) => Promise<T>,
  ) {
    const start = new Date();
    // Generation and review share one deadline, including the 8s prediction limit.
    const signal = AbortSignal.timeout(
      feature === 'translation' ? 28_000 : 8_000,
    );
    let usage: ReturnType<typeof languageUsage> = null;
    let output: T | null = null;
    try {
      const key = this.settings.key(s);
      output = await run(async (system, input, mode) => {
        const result = await this.provider.complete(
          key,
          s.model,
          system,
          input,
          mode,
          signal,
        );
        usage = languageUsage(usage, result.usage);
        if (result.finishReason !== 'stop')
          throw new ReviewFailure('模型未完整返回结果');
        return result.content;
      });
    } catch (error) {
      if (error instanceof BusinessException) throw error;
    } finally {
      // Keep billed usage even when the review fails or hits the prediction limit.
      if (usage) await this.recordUsage(manager, feature, start, usage);
    }
    return output;
  }

  private async recordUsage(
    manager: EntityManager,
    feature: Feature,
    start: Date,
    u: ReturnType<typeof languageUsage>,
  ) {
    await manager.query(
      `INSERT INTO whatsapp_ai_usage_daily AS a(day,feature,input_tokens,output_tokens,total_tokens,cost)
    VALUES(($1::timestamptz AT TIME ZONE 'Asia/Shanghai')::date,$2,$3,$4,$5,$6)
    ON CONFLICT(day,feature) DO UPDATE SET
      input_tokens=coalesce(a.input_tokens+excluded.input_tokens,a.input_tokens,excluded.input_tokens),
      output_tokens=coalesce(a.output_tokens+excluded.output_tokens,a.output_tokens,excluded.output_tokens),
      total_tokens=coalesce(a.total_tokens+excluded.total_tokens,a.total_tokens,excluded.total_tokens),
      cost=coalesce(a.cost+excluded.cost,a.cost,excluded.cost)`,
      [
        start,
        feature,
        u?.input ?? null,
        u?.output ?? null,
        u?.total ?? null,
        u?.estimatedCost ?? null,
      ],
    );
  }
  // 同一身份已有单请求限制。先占用额度，模型超时或返回无效内容也计入。
  private reservePrediction(identity: string, emptyKey?: string) {
    const now = Date.now();
    const recent = (this.attempts.get(identity) ?? []).filter(
      (a) => now - a.at < SUGGESTION_WINDOW_MS,
    );
    const repeated = emptyKey && recent.find((a) => a.emptyKey === emptyKey);
    if (repeated && repeated.preview) return repeated;
    if (
      repeated ||
      recent.length >= MAX_SUGGESTIONS ||
      (emptyKey &&
        recent.filter((a) => a.emptyKey).length >= MAX_EMPTY_SUGGESTIONS)
    )
      chatFail('TOO_MANY_REQUESTS', '会话建议请求过于频繁', 429);
    const attempt: PredictionAttempt = { at: now, emptyKey };
    recent.push(attempt);
    this.attempts.set(identity, recent);
    // 仅在内存短时复用空稿结果，最后一次请求过期后释放整个身份的窗口。
    setTimeout(() => {
      delete attempt.preview;
      if (this.attempts.get(identity) === recent)
        this.attempts.delete(identity);
    }, SUGGESTION_WINDOW_MS).unref();
    return attempt;
  }

  async suggest(id: string, draft: string, user: AuthenticatedUser) {
    await this.whatsapp.assertCanSuggest(id, user);
    const s = await this.settings.current();
    if (
      !s.suggestion_enabled ||
      !s.encrypted_key ||
      !(await this.personal(user))
    )
      chatFail('CONFLICT', '会话建议未启用', 409);
    if (this.pending.has(user.identityId))
      chatFail('TOO_MANY_REQUESTS', '上一次预测尚未完成', 429);
    this.pending.add(user.identityId);
    try {
      const messages = await this.whatsapp.textForAssistant(id);
      if (!messages.some((m) => m.direction === 'inbound'))
        return { mode: 'none', suggestion: '', zh: '' };
      const input = JSON.stringify({ messages, draft });
      const attempt = this.reservePrediction(
        user.identityId,
        draft
          ? undefined
          : createHash('sha256')
              .update(id)
              .update(s.model)
              .update(input)
              .digest('hex'),
      );
      if (attempt.preview) return attempt.preview;
      const output = await this.generate(
        this.db.manager,
        s,
        'suggestion',
        async (complete) => {
          const preview = suggestionOutput(
            await complete(suggestionPrompt, input, 'suggestion'),
            draft,
          );
          if (preview.mode === 'replace') {
            this.reservePrediction(user.identityId);
            try {
              await reviewTranslation(
                complete,
                draft,
                preview.suggestion,
                'en',
              );
            } catch (error) {
              if (error instanceof NumberMismatch)
                return { mode: 'none', suggestion: '', zh: '' };
              throw error;
            }
          }
          return preview;
        },
      );
      if (!output) chatFail('INTERNAL_SERVER_ERROR', '暂时无法生成建议', 502);
      await this.whatsapp.assertCanSuggest(id, user);
      if (!draft) attempt.preview = output;
      return output;
    } finally {
      this.pending.delete(user.identityId);
    }
  }
  async translate(id: string, messageId: string, user: AuthenticatedUser) {
    await this.whatsapp.conversation(id, user);
    const [message] = await this.whatsapp.textForAssistant(id, messageId);
    if (!message) chatFail('NOT_FOUND', '文字消息不存在', 404);
    const hash = createHash('sha256').update(message.text).digest();
    const key = messageId.toLowerCase() + ':' + hash.toString('hex');
    const active = this.translations.get(key);
    // Bound the number of open advisory-lock transactions during provider delays.
    if (!active && this.translations.size >= 3)
      chatFail('TOO_MANY_REQUESTS', '翻译繁忙，请稍后再试', 429);
    const job = active ?? this.readOrTranslate(messageId, hash, message.text);
    if (!active) this.translations.set(key, job);
    const result = await job.finally(() => {
      if (!active) this.translations.delete(key);
    });
    if (!result) chatFail('INTERNAL_SERVER_ERROR', '暂时无法翻译，请重试', 502);
    await this.whatsapp.conversation(id, user);
    const [current] = await this.whatsapp.textForAssistant(id, messageId);
    if (current?.text !== message.text)
      chatFail('CONFLICT', '消息已更新，请刷新', 409);
    return { ...result, cached: !!active || result.cached };
  }
  private readOrTranslate(messageId: string, hash: Buffer, text: string) {
    return this.db.transaction(async (m) => {
      // Only one caller may translate this message revision across API processes.
      await m.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'wa-translation:' + messageId.toLowerCase(),
      ]);
      const [saved] = await m.query<Translation[]>(
        'SELECT target,translation FROM whatsapp_message_translations WHERE message_id=$1 AND source_hash=$2',
        [messageId, hash],
      );
      if (saved) return { ...saved, cached: true };
      const s = await this.settings.current(m);
      if (!s.message_translation_enabled || !s.encrypted_key)
        chatFail('CONFLICT', '会话翻译未启用', 409);
      const translated = await this.generate(
        m,
        s,
        'translation',
        async (complete) => {
          const draft = translationOutput(
            await complete(translationPrompt, text, 'translation'),
          );
          await reviewTranslation(
            complete,
            text,
            draft.translation,
            draft.target,
          );
          return draft;
        },
      );
      if (!translated) return null;
      await m.query(
        'INSERT INTO whatsapp_message_translations(message_id,source_hash,target,translation) VALUES($1,$2,$3,$4)',
        [messageId, hash, translated.target, translated.translation],
      );
      return { ...translated, cached: false };
    });
  }
}
