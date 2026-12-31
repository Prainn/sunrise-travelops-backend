import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { isFullAdministrator, isReservedBoss } from '../auth/account-access';
import type { AuthenticatedUser } from '../auth/auth.types';
import { signatureCard } from '../mail/mail-signature';
import { chatFail } from '../whatsapp/whatsapp.policy';
import { DeepSeek, languageUsage, ReviewFailure } from './deepseek';
import { ReviewSettings } from './review-settings.service';
import type { Model } from './review.dto';
import type { LanguageTaskDto, LanguageListDto } from './language.dto';
import {
  checkLanguageReview,
  languageOutput,
  languagePrompt,
  NumberMismatch,
  languageReviewPrompt,
} from './language-output';

export interface TaskResult {
  id: string;
  status: 'running' | 'completed' | 'failed';
  result: string | null;
  failure: string | null;
  sourceLanguage: 'zh' | 'en' | null;
}
interface FailureDetail {
  stage: 'generation' | 'review';
  content: string | null;
  review: string | null;
}
export interface RecordRow extends TaskResult {
  failureDetail: FailureDetail | null;
  createdAt: Date;
  actorName: string;
  username: string;
  mode: LanguageTaskDto['mode'];
  direction: LanguageTaskDto['direction'];
  input: string;
  model: Model;
  usage: unknown;
}

type NumberReview = { preview: string } & (
  | (NumberMismatch['difference'] & { kind: NumberMismatch['kind'] })
  | { kind: 'unverified' }
);

@Injectable()
export class LanguageService {
  private readonly logger = new Logger(LanguageService.name);
  private readonly pending = new Set<Promise<unknown>>();
  private draining = false;
  // 本人临时预览独立于管理记录，过期后不可通过任务接口取回。
  private readonly reviews = new Map<
    string,
    { failure: string; data: NumberReview }
  >();

  private rememberReview(id: string, failure: string, data: NumberReview) {
    if (this.reviews.size >= 100) {
      const oldest = this.reviews.keys().next().value;
      if (oldest) this.reviews.delete(oldest);
    }
    this.reviews.set(id, { failure, data });
    setTimeout(() => this.reviews.delete(id), 10 * 60_000).unref();
  }
  constructor(
    private readonly db: DataSource,
    private readonly settings: ReviewSettings,
    private readonly provider: DeepSeek,
  ) {}

  private assertUser(user: AuthenticatedUser) {
    if (
      !user.permissions.includes('website:ai-review:submit') ||
      !(
        isFullAdministrator(user) ||
        isReservedBoss(user) ||
        (user.scope === 'website' &&
          user.roles.some(
            (role) => role === 'COORDINATOR' || role === 'BUSINESS_MANAGER',
          ))
      )
    )
      chatFail('AUTH_FORBIDDEN', '无翻译或润色权限', 403);
  }

  async tools(user: AuthenticatedUser) {
    this.assertUser(user);
    const s = await this.settings.current();
    const [actor] = await this.db.query<{ name: string | null }[]>(
      'SELECT english_name AS name FROM users WHERE id=$1',
      [user.id],
    );
    return {
      translationEnabled: !!s.encrypted_key && s.translation_enabled,
      polishEnabled: !!s.encrypted_key && s.polish_enabled,
      signature: actor?.name?.trim() ? signatureCard(actor.name.trim()) : null,
    };
  }

  private async expire(m: EntityManager) {
    await m.query(
      "UPDATE website_language_tasks SET status='failed',failure='处理已中断，请重新生成' WHERE status='running' AND created_at<now()-interval '3 minutes'",
    );
  }

  async onModuleDestroy() {
    this.draining = true;
    while (this.pending.size) await Promise.allSettled(this.pending);
  }
  private track<T>(job: Promise<T>) {
    this.pending.add(job);
    return job.finally(() => this.pending.delete(job));
  }
  start(input: LanguageTaskDto, user: AuthenticatedUser) {
    this.assertUser(user);
    if (this.draining) throw new ServiceUnavailableException();
    if (
      (input.mode !== 'translate' && input.direction !== 'auto') ||
      input.input.includes('\0')
    )
      chatFail('VALIDATION_ERROR', '请检查输入内容和语言方向', 400);
    return this.track(this.accept(input, user));
  }

  private async accept(input: LanguageTaskDto, user: AuthenticatedUser) {
    const job = await this.db.transaction(async (m) => {
      const config = await this.settings.current(m, 'share');
      await this.expire(m);
      const replay = async () => {
        const [old] = await m.query<{ id: string; matches: boolean }[]>(
          'SELECT id,(mode=$3 AND direction=$4 AND input=$5) AS matches FROM website_language_tasks WHERE identity_id=$1 AND request_id=$2',
          [
            user.identityId,
            input.requestId,
            input.mode,
            input.direction,
            input.input,
          ],
        );
        if (old && !old.matches) chatFail('CONFLICT', '请求内容已变更', 409);
        return old;
      };
      const old = await replay();
      if (old) return { id: old.id };
      if (
        !(input.mode === 'translate'
          ? config.translation_enabled
          : config.polish_enabled) ||
        !config.encrypted_key
      )
        chatFail('CONFLICT', '当前功能未启用或未配置密钥', 409);
      const key = this.settings.key(config);
      const [inserted] = await m.query<{ id: string }[]>(
        `INSERT INTO website_language_tasks(identity_id,actor_id,actor_name,username,request_id,mode,direction,input,model)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
        [
          user.identityId,
          user.id,
          user.nickname,
          user.username,
          input.requestId,
          input.mode,
          input.direction,
          input.input,
          config.model,
        ],
      );
      if (inserted) return { id: inserted.id, key, model: config.model };
      const concurrent = await replay();
      if (!concurrent)
        chatFail('CONFLICT', '上次请求仍在处理中，请稍后重试', 409);
      return { id: concurrent.id };
    });
    if (job.key)
      void this.track(this.run(job.id, job.key, job.model, input)).catch(() =>
        this.logger.error('翻译与润色状态写入失败'),
      );
    return { id: job.id };
  }

  private async run(
    id: string,
    key: string,
    model: Model,
    input: LanguageTaskDto,
  ) {
    let detail: FailureDetail = {
      stage: 'generation',
      content: null,
      review: null,
    };
    let usage = null,
      output = null,
      failure = null;
    try {
      const response = await this.provider.complete(
        key,
        model,
        languagePrompt(input),
        input.input,
        'language',
      );
      detail.content =
        typeof response.content === 'string' ? response.content : null;
      usage = response.usage;
      if (response.finishReason !== 'stop')
        throw new ReviewFailure('模型未完整返回结果，请重试');
      const draft = languageOutput(input, response.content);
      detail = { stage: 'review', content: draft.result, review: null };
      // 复核期间进程中断时，过期处理仍能保留送审正文。成功后在同一条更新中清空。
      await this.db.query(
        "UPDATE website_language_tasks SET failure_detail=$2,usage=$3 WHERE id=$1 AND status='running'",
        [id, detail, usage],
      );
      const review = await this.provider.complete(
        key,
        model,
        languageReviewPrompt(input.mode, draft.sourceLanguage),
        JSON.stringify({ source: input.input, result: draft.result }),
        'language-review',
      );
      detail.review =
        typeof review.content === 'string' ? review.content : null;
      usage = languageUsage(usage, review.usage);
      if (review.finishReason !== 'stop')
        throw new ReviewFailure('复核未完整返回结果，请重新生成');
      checkLanguageReview(input, draft, review.content);
      output = draft;
    } catch (err) {
      failure =
        err instanceof ReviewFailure ? err.message : '语言处理失败，请稍后重试';
      if (detail.stage === 'review' && detail.content) {
        this.rememberReview(
          id,
          failure,
          err instanceof NumberMismatch
            ? { kind: err.kind, preview: detail.content, ...err.difference }
            : { kind: 'unverified', preview: detail.content },
        );
      }
    }
    await this.db.query(
      `UPDATE website_language_tasks SET status=$2,source_language=$3,result=$4,failure=$5,usage=$6,failure_detail=$7 WHERE id=$1 AND status='running'`,
      [
        id,
        output ? 'completed' : 'failed',
        output?.sourceLanguage ?? null,
        output?.result ?? null,
        failure,
        usage,
        output ? null : detail,
      ],
    );
  }

  async result(id: string, user: AuthenticatedUser) {
    this.assertUser(user);
    await this.expire(this.db.manager);
    const [row] = await this.db.query<TaskResult[]>(
      'SELECT id,status,result,failure,source_language AS "sourceLanguage" FROM website_language_tasks WHERE id=$1 AND identity_id=$2',
      [id, user.identityId],
    );
    if (!row) chatFail('NOT_FOUND', '记录不存在', 404);
    const review = this.reviews.get(row.id);
    const numberReview =
      review && row.status === 'failed' && review.failure === row.failure
        ? review.data
        : null;
    return { ...row, numberReview };
  }

  async list(q: LanguageListDto, user: AuthenticatedUser) {
    this.settings.assertManager(user);
    await this.expire(this.db.manager);
    const where = `FROM website_language_tasks t
      LEFT JOIN users u ON u.id=t.actor_id
      WHERE ($1::text IS NULL OR t.mode=$1)
      AND ($2::text IS NULL OR t.status=$2)
      AND ($3::timestamptz IS NULL OR t.created_at >= $3) AND ($4::timestamptz IS NULL OR t.created_at < $4)
      AND (strpos(lower(u.nickname),lower($5))>0 OR strpos(lower(t.actor_name),lower($5))>0 OR strpos(lower(t.username),lower($5))>0)
      AND (strpos(lower(t.input),lower($6))>0 OR strpos(lower(t.result),lower($6))>0)`;
    const values = [
      q.mode ?? null,
      q.status ?? null,
      q.from ?? null,
      q.to ?? null,
      q.actor?.trim() ?? '',
      q.keyword?.trim() ?? '',
    ];
    const [{ total }] = await this.db.query<{ total: number }[]>(
      'SELECT count(*)::int AS total ' + where,
      values,
    );
    const list = await this.db.query<RecordRow[]>(
      `SELECT t.id,t.created_at AS "createdAt",COALESCE(NULLIF(btrim(u.nickname),''),t.actor_name) AS "actorName",
       t.username,t.mode,t.direction,t.source_language AS "sourceLanguage",t.input,t.result,t.model,t.status,t.usage,t.failure,
         CASE WHEN t.status='failed' THEN t.failure_detail END AS "failureDetail" ${where}
      ORDER BY t.created_at DESC,t.id DESC LIMIT $7 OFFSET $8`,
      [...values, q.pageSize, (q.page - 1) * q.pageSize],
    );
    return { list, total, page: q.page, pageSize: q.pageSize };
  }
}
