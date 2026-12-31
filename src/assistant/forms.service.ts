import { isDeepStrictEqual } from 'node:util';
import { HttpException, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { z } from 'zod';
import { isFullAdministrator, isReservedBoss } from '../auth/account-access';
import { WebsiteService } from '../website/website.service';
import { MailService } from '../mail/mail.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { IntakeRecords, type IntakeData } from './intake-records';
import { Models } from './models.service';
import { ReviewFailure } from '../ai-review/deepseek';
import { Chat, initialTitle, writable } from './chat.service';
import {
  manualPatch,
  editedFields,
  cityDay,
  mergeManualDays,
  merge,
  preview,
  type Fields,
} from './form-preview';
import {
  formDecoder,
  readForm,
  formHistory,
  intakeChanges,
  prompt,
  intakeInstruction,
  modelDraft,
  type SelectedMessage,
} from './form-extraction';
import {
  intakeContacts,
  intakeMask,
  intakeReply,
  normalizeServiceDates,
} from './form-entry';
import { intakeSource } from './intake-source';
import {
  preferenceSummary,
  preferenceText,
  cleanPreferences,
  removedSummaryCities,
  type PreferenceParts,
} from './intake-summary';
import { today } from '../website/catalog.schema';
import {
  contacts,
  checkVersion,
  fail,
  one,
  read,
  requireAction,
  text,
  uuid,
  version,
  type User,
} from './shared';
const origin = z.discriminatedUnion('channel', [
  z.strictObject({
    channel: z.literal('mail'),
    id: uuid,
    messageId: uuid,
    version,
  }),
  z.strictObject({ channel: z.literal('whatsapp'), id: uuid, version }),
]);
const start = z.strictObject({
  requestId: uuid,
  sessionId: uuid,
  messages: z
    .array(
      z.strictObject({
        turnId: uuid.toLowerCase(),
        role: z.enum(['user', 'assistant']),
      }),
    )
    .min(1)
    .max(100)
    .refine(
      (items) =>
        new Set(items.map((item) => item.turnId + item.role)).size ===
        items.length,
      '不能重复选择同一条消息',
    ),
  inquiryId: uuid.optional(),
  ownerId: uuid.optional(),
  source: origin.optional(),
});
const direct = start
  .pick({
    requestId: true,
    sessionId: true,
    ownerId: true,
    source: true,
  })
  .extend({ question: text.optional(), asOriginal: z.boolean().optional() })
  .refine(
    (v) =>
      Boolean(v.source) !== Boolean(v.question) &&
      (!v.asOriginal || !!v.question),
    '请输入客户资料或选择一个来源',
  );
type Start = z.infer<typeof start> & { guided?: boolean };
type Payload = {
  start: Start;
  original: string[];
  fields: Fields;
  sourceChannel?: {
    contactInfo?: string;
    acquisitionSource?: string;
    receivedAt?: string | null;
  };
  previousFields?: Fields;
  letterOptions?: { id: number; start: number; end: number }[];
  preview?: Awaited<ReturnType<typeof preview>>;
  endDate?: string;
  multipleTrips?: boolean;
  pendingDays?: number[];
  pendingSummaryCities?: string[];
  preferenceParts?: PreferenceParts;
  corrections: string[];
  questionsBefore?: Record<number, string[]>;
  requests: string[];
};
type Task = {
  id: string;
  session_id: string;
  state: string;
  version: number;
  payload: Payload | null;
  result: { inquiryId: string; itineraryId: string; code: string } | null;
};
type Job = {
  id: string;
  version: number;
  payload: Payload;
  turn: Awaited<ReturnType<Chat['reserve']>>;
  note?: string;
  patch?: Fields;
  previous?: Task;
  calendar?: Pick<Fields, 'plannedDays' | 'startDate' | 'serviceDates'>;
};

function inquiryCalendar(existing?: Job['calendar']) {
  if (!existing) return;
  const { plannedDays, startDate, serviceDates } = existing;
  return { plannedDays, startDate, serviceDates };
}

function managesWebsite(u: User) {
  return (
    isFullAdministrator(u) ||
    isReservedBoss(u) ||
    (u.scope === 'website' && u.roles.includes('BUSINESS_MANAGER'))
  );
}

@Injectable()
export class Forms {
  constructor(
    private db: DataSource,
    private models: Models,
    private site: WebsiteService,
    private chat: Chat,
    private records: IntakeRecords,
    private mail: MailService,
    private whatsapp: WhatsappService,
  ) {}
  private async access(m: EntityManager, u: User, q: Start, lock = false) {
    requireAction(u, 'website:inquiry:list');
    requireAction(u, 'website:itinerary:create');
    const manager = managesWebsite(u);
    if (!manager && !(u.scope === 'website' && u.roles.includes('COORDINATOR')))
      fail('当前身份不能通过助手建单', 403);
    if (q.ownerId && (q.inquiryId || q.source))
      fail('已有询盘和工作台来源须沿用原负责计调', 400);
    if (!manager && q.ownerId && q.ownerId !== u.id)
      fail('计调不能指定其他负责人', 403);
    let ownerId = q.ownerId ?? (manager ? undefined : u.id);
    if (!q.inquiryId) requireAction(u, 'website:inquiry:create');
    const src = q.source;
    let receivedAt: string | null = null;
    if (src) {
      requireAction(u, src.channel + ':inquiry:create');
      if (q.guided)
        requireAction(
          u,
          src.channel === 'mail'
            ? 'mail:thread:list'
            : 'whatsapp:conversation:list',
        );
      const r =
        src.channel === 'mail'
          ? await this.mail.thread(src.id, u, m, lock)
          : await this.whatsapp.conversation(src.id, u, m, lock);
      if ((q.guided || !manager) && r.ownerId !== u.id)
        fail('只能选择本人负责的会话', 403);
      if (q.guided && 'state' in r && r.state === 'archived')
        fail('历史会话只读');
      if (!r.ownerId) fail('请先在工作台分配负责计调');
      ownerId = r.ownerId;
      if (r.inquiryId && r.inquiryId !== q.inquiryId) {
        const known = await this.site.inquiry(r.inquiryId, u, m);
        fail('会话已绑定询盘，请在原询盘追加行程', 409, {
          inquiryId: known.id,
        });
      }
      if (q.inquiryId && !r.inquiryId) fail('来源尚未关联此询盘');
      checkVersion(r.version, src.version);
      if (src.channel === 'mail')
        receivedAt = (await this.mail.original(m, src.id, src.messageId))
          .receivedAt;
    }
    if (!q.inquiryId) {
      if (!ownerId) fail('请选择负责计调', 400);
      if (!manager) return { ownerId, owner: u.nickname, receivedAt };
      const owners = await this.site.owners(u, 'website', m);
      const selected = owners.find((o) => o.id === ownerId);
      if (!selected) fail('请选择启用的独立站计调', 400);
      return { ownerId, owner: selected.name, receivedAt };
    }
    const e = await this.site.inquiry(q.inquiryId, u, m, lock);
    if (
      (!manager && e.ownerId !== u.id) ||
      (src && e.ownerId !== ownerId) ||
      e.businessUnit !== 'website' ||
      !e.canEdit ||
      !e.canCreateItinerary
    )
      fail('请核对独立站询盘归属和编辑权限', 403);
    return { existing: e, ownerId: e.ownerId, owner: e.owner };
  }
  private async lookup(m: EntityManager, u: User, id: string, lock = false) {
    const task = await one<Task>(
      m,
      'SELECT * FROM website_ai_forms WHERE id=$1 AND owner_id=$2 AND identity_id=$3' +
        (lock ? ' FOR UPDATE' : ''),
      [id, u.id, u.identityId],
    );
    // Only a locked edit needs the per-topic draft. The public field stays text.
    if (!lock && task.payload) delete task.payload.preferenceParts;
    return task;
  }
  private async validAnswers(m: EntityManager, u: User, p: Payload) {
    const ids = p.start.messages
      .filter((item) => item.role === 'assistant')
      .map((item) => item.turnId);
    if (!ids.length) return true;
    const turns = await this.chat.formTurns(m, u, ids);
    return turns.length === ids.length && turns.every((t) => t.answer.trim());
  }
  private async checkAnswers(m: EntityManager, u: User, p: Payload) {
    if (!(await this.validAnswers(m, u, p)))
      fail('所选助手回复已失效，请取消任务后重新选择');
  }
  async get(u: User, id: string, m = this.db.manager) {
    const task = await this.lookup(m, u, id);
    if (task.payload) {
      const { start } = task.payload;
      try {
        await this.access(m, u, start);
      } catch (error) {
        // A reassigned, stale or already-bound conversation cannot be read.
        // Return just enough for its original operator to discard this draft.
        if (
          start.guided &&
          start.source &&
          error instanceof HttpException &&
          [403, 404, 409].includes(error.getStatus())
        ) {
          return { ...task, state: 'invalidated', payload: null };
        }
        throw error;
      }
      if (!(await this.validAnswers(m, u, task.payload)))
        return { ...task, state: 'invalidated', payload: null };
    }
    if (task.result) {
      const r = await this.site.inquiry(task.result.inquiryId, u, m);
      if (
        r.businessUnit !== 'website' ||
        (!managesWebsite(u) && r.ownerId !== u.id)
      )
        fail('询盘已转交', 403);
    }
    return task.state === 'processing' ? { ...task, payload: null } : task;
  }
  async record(u: User, session: string, turn: string, input: unknown) {
    const { attempt } = read(
      z.strictObject({
        attempt: z.coerce.number().int().min(1).max(2147483647),
      }),
      input,
    );
    const m = this.db.manager;
    await this.chat.session(m, u, session);
    const { formId, question, refs, details, saved } = await this.records.read(
      m,
      session,
      turn,
      attempt,
    );
    for (const ref of refs) await this.chat.session(m, u, ref);
    const { selection, ...data } = details;
    const original: { role: 'user' | 'assistant'; text: string }[] = [];
    if (formId && selection) {
      const task = await this.get(u, formId, m);
      if (task.state === 'invalidated') fail('所选回复已失效', 404);
      if (task.result) {
        requireAction(u, 'website:itinerary:list');
        await one(
          m,
          "SELECT id FROM website_itineraries WHERE id=$1 AND inquiry_id=$2 AND business_unit='website'",
          [task.result.itineraryId, task.result.inquiryId],
        );
      }
      const { source, messages, guidedOriginal } = selection;
      if (!task.payload) {
        // Confirm and cancel clear the editable draft. Recheck the live sources.
        const inquiryId = task.result?.inquiryId ?? selection.inquiryId;
        if (!task.result && inquiryId) {
          const r = await this.site.inquiry(inquiryId, u, m);
          if (
            r.businessUnit !== 'website' ||
            (!managesWebsite(u) && r.ownerId !== u.id)
          )
            fail('询盘已转交', 403);
        }
        if (source) {
          requireAction(u, source.channel + ':inquiry:create');
          if (guidedOriginal)
            requireAction(
              u,
              source.channel === 'mail'
                ? 'mail:thread:list'
                : 'whatsapp:conversation:list',
            );
          const current =
            source.channel === 'mail'
              ? await this.mail.thread(source.id, u, m)
              : await this.whatsapp.conversation(source.id, u, m);
          if (
            ((!!guidedOriginal || !managesWebsite(u)) &&
              current.ownerId !== u.id) ||
            (current.inquiryId ?? undefined) !== inquiryId
          )
            fail('来源已变更', 403);
          if (source.channel === 'mail')
            await this.mail.original(m, source.id, source.messageId);
        }
      }
      if (guidedOriginal)
        return {
          question,
          original: [{ role: 'user', text: guidedOriginal }],
          ...data,
          saved,
        };
      const turns = await this.chat.formTurns(
        m,
        u,
        messages.map((v) => v.turnId),
      );
      for (const { turnId, role } of messages) {
        const t = turns.find((v) => v.id === turnId);
        const value = role === 'user' ? t?.question : t?.answer;
        if (!value) fail('所选消息已失效', 404);
        original.push({ role, text: value });
      }
    }
    return { question, original, ...data, saved };
  }

  async start(u: User, input: unknown) {
    const first =
      input && typeof input === 'object' && 'messages' in input
        ? undefined
        : read(direct, input);
    const q: Start = first
      ? {
          guided: true,
          requestId: first.requestId,
          sessionId: first.sessionId,
          ownerId: first.ownerId,
          source: first.source,
          messages: [{ turnId: first.requestId, role: 'user' }],
        }
      : read(start, input);
    await this.models.enabled('assistant');
    const job = await this.db.transaction(async (m): Promise<Job | Task> => {
      const s = await this.chat.session(m, u, q.sessionId, true);
      if (s.intake !== !!first) fail('请使用与会话一致的录入方式', 400);
      const [existing] = await m.query<{ id: string }[]>(
        `SELECT id FROM website_ai_forms WHERE id=$1 OR
          (session_id=$2 AND owner_id=$3 AND identity_id=$4 AND state='processing'
           AND ((payload->'start') - 'requestId') @> ($5::jsonb - 'requestId')
           AND ((payload->'start') - 'requestId') <@ ($5::jsonb - 'requestId')) ORDER BY (id=$1) DESC LIMIT 1`,
        [q.requestId, q.sessionId, u.id, u.identityId, q],
      );
      if (existing) return this.get(u, existing.id, m);
      writable(s);
      const target = await this.access(m, u, q);
      if (first) {
        const [prior] = await m.query<{ id: string }[]>(
          "SELECT id FROM website_ai_forms WHERE session_id=$1 AND state<>'cancelled' LIMIT 1",
          [s.id],
        );
        if (prior) fail('本会话已有询盘或待核对的资料，请刷新会话');
        const source = q.source
          ? await intakeSource(
              m,
              u,
              q.source,
              this.whatsapp,
              (await this.site.snapshot(m, 'website')).config.cities,
            )
          : undefined;
        const content = source?.content ?? first.question!;
        const question =
          first.question ??
          (q.source?.channel === 'mail'
            ? '已选择邮件会话'
            : '已选择 WhatsApp 会话');
        const fields =
          source?.fields ??
          (first.asOriginal ? { originalMessage: content } : {});
        const payload: Payload = {
          start: q,
          original: [content],
          fields,
          corrections: [],
          requests: [q.requestId],
          ...(source && {
            sourceChannel: {
              contactInfo: fields.contactInfo,
              acquisitionSource: fields.acquisitionSource,
              receivedAt: source.receivedAt ?? target.receivedAt,
            },
          }),
        };
        return this.begin(m, s, u, payload, question);
      }
      const turns = await this.chat.formTurns(
        m,
        u,
        q.messages.map((item) => item.turnId),
        s.id,
      );
      const selected = turns.flatMap((t) =>
        (['user', 'assistant'] as const)
          .filter((role) =>
            q.messages.some(
              (item) => item.turnId === t.id && item.role === role,
            ),
          )
          .map((role) => ({
            turnId: t.id,
            role,
            content: role === 'user' ? t.question : t.answer,
          })),
      );
      if (
        selected.length !== q.messages.length ||
        selected.some((item) => !item.content.trim())
      )
        fail('请勾选当前会话中可查看的消息，不能重复选择', 400);
      const payload: Payload = {
        start: {
          ...q,
          messages: selected.map(({ turnId, role }) => ({ turnId, role })),
        },
        original: selected.map((item) => item.content),
        fields: {},
        corrections: [],
        requests: [q.requestId],
      };
      return this.begin(
        m,
        s,
        u,
        payload,
        '核对所选消息',
        inquiryCalendar(target.existing),
      );
    });
    return 'turn' in job ? this.fill(u, job) : job;
  }
  private async begin(
    m: EntityManager,
    session: Awaited<ReturnType<Chat['session']>>,
    u: User,
    payload: Payload,
    question: string,
    calendar?: Job['calendar'],
  ): Promise<Job> {
    const { sessionId, requestId } = payload.start;
    const turn = await this.chat.reserve(
      m,
      session,
      requestId,
      question,
      [],
      'form',
    );
    await m.query(
      "INSERT INTO website_ai_forms(id,session_id,owner_id,identity_id,state,payload) VALUES ($1,$2,$3,$4,'processing',$5)",
      [requestId, sessionId, u.id, u.identityId, payload],
    );
    return { id: requestId, version: 1, payload, turn, calendar };
  }
  private async extract(u: User, job: Job, record?: IntakeData) {
    const {
      turn,
      note,
      patch,
      payload: {
        start: q,
        original,
        fields: before,
        corrections,
        questionsBefore,
      },
    } = job;
    const previousQuestions = job.payload.preview?.questions ?? [];
    const draft = structuredClone(patch ? merge(before, patch) : before);
    if (patch?.requirements !== undefined) delete job.payload.preferenceParts;
    if (job.previous && !note)
      return {
        fields: draft,
        changes: [],
        questions: previousQuestions,
      };

    const selected: SelectedMessage[] = original.map((value, i) => ({
      id: i + 1,
      role: q.messages[i].role,
      text: value,
    }));
    const prior = job.payload.preview;
    const local =
      q.guided && (!q.source || note)
        ? intakeContacts(
            note ?? original[0],
            !draft.customerName &&
              prior?.issues.length === 1 &&
              prior.locations[0]?.field === 'customerName',
          )
        : undefined;
    if (local?.nameOnly) {
      return {
        fields: merge(draft, local.personal),
        changes: [],
        questions: [],
      };
    }
    const personal = q.guided
      ? (local?.personal ?? {})
      : contacts(
          note ??
            selected
              .filter((m) => m.role === 'user')
              .map((m) => m.text)
              .join('\n'),
        );
    // Keep the complete conversation for the planner. In a normal correction
    // the current draft and last question are enough. Replaying old material
    // leads to the model restoring superseded days and totals.
    const hide = intakeMask(draft.customerName, personal.customerName);
    const current = q.guided ? hide(note ?? original[0]) : '';
    const input = q.guided
      ? {
          today: today(),
          ...((q.source || note) && {
            已填资料: modelDraft(
              {
                ...draft,
                // The inbox fixes the channel. It is not a request for a reply.
                contactChannel: q.source ? undefined : draft.contactChannel,
                requirements: draft.requirements && hide(draft.requirements),
              },
              job.payload.preferenceParts &&
                Object.fromEntries(
                  Object.entries(job.payload.preferenceParts).map(
                    ([topic, text]) => [topic, hide(text)],
                  ),
                ),
            ),
          }),
          ...(job.payload.multipleTrips && {
            待选询价: [...original, ...corrections.slice(0, -1)].map(hide),
          }),
          ...(previousQuestions.length && {
            上次提问: previousQuestions.join('\n'),
          }),
          ...(note ? { 本次补充: current } : { 本次资料: current }),
        }
      : {
          ...(note ? { note } : { messages: selected }),
          hasCustomerName: !!(
            job.calendar ||
            personal.customerName ||
            draft.customerName
          ),
          ...(job.calendar && { inquiry: job.calendar }),
        };
    try {
      const { preferenceParts, ...result } = await this.models.json(
        {
          feature: 'assistant',
          step: 'form',
          userId: u.id,
          sessionId: q.sessionId,
          turnId: turn.id,
        },
        q.guided
          ? intakeInstruction(
              !!note,
              !!draft.requirements && !job.payload.preferenceParts,
            )
          : prompt,
        input,
        formDecoder(
          (issues) => {
            if (record)
              record.invalidFields = issues.map(({ path, code }) => ({
                path,
                code,
              }));
          },
          q.guided ? (job.payload.preferenceParts ?? {}) : undefined,
          current,
        ),
        undefined,
        note && !q.guided
          ? formHistory(selected, corrections, draft, questionsBefore)
          : [],
        record,
      );
      const intake = q.guided ? intakeChanges(result, current) : undefined;
      if (intake?.reset) draft.days = [];
      const part = readForm(
        intake?.reply ?? result,
        selected,
        note || q.guided ? draft : undefined,
        job.calendar?.serviceDates,
      );
      if (record) {
        record.mapped = structuredClone({
          fields: part.values,
          originals: [...part.originals],
          questions: part.questions,
        });
        record.stage = 'merge';
      }
      const f = merge(draft, part.values);
      if (intake) {
        if (part.values.requirements) {
          const parts =
            preferenceParts &&
            cleanPreferences(preferenceParts, before, f, current);
          const summary = parts
            ? preferenceText(parts)
            : preferenceSummary(part.values.requirements, before, f, current);
          if (summary) {
            f.requirements = summary;
            job.payload.preferenceParts =
              patch?.requirements === undefined ? parts : undefined;
          } else if (draft.requirements) f.requirements = draft.requirements;
          else delete f.requirements;
        }
        if (note) {
          const pending = new Set(intake.reset ? [] : job.payload.pendingDays);
          for (const day of part.values.days ?? []) pending.delete(day.number);
          for (const day of intake.missed) pending.add(day);
          if (intake.missedReset)
            for (const day of draft.days ?? []) pending.add(day.number);
          job.payload.pendingDays = [...pending];
        } else if (intake.missed.length) {
          part.changes.push('部分每日城市找不到对应原句，未自动填写。');
        }
      }
      if (q.guided && !job.previous && q.source) {
        Object.assign(f, draft);
      }
      if (q.guided) {
        if (part.multipleTrips !== undefined)
          job.payload.multipleTrips = part.multipleTrips;
        if (part.endDate && !f.serviceDates?.length) {
          job.payload.endDate = part.endDate;
          if (f.startDate && !f.plannedDays) {
            const length =
              (Date.parse(part.endDate) - Date.parse(f.startDate)) / 86400000 +
              1;
            if (length >= 1 && length <= 365) f.plannedDays = length;
          }
        } else if (
          part.values.startDate ||
          part.values.plannedDays ||
          part.values.serviceDates
        ) {
          delete job.payload.endDate;
        }
      }
      const { letter } = part;
      if (letter.length > 20000)
        part.changes.push('客户来信超过 20,000 字，可从所选消息中摘录原文。');
      else if (letter && !draft.originalMessage) f.originalMessage = letter;
      return {
        fields: merge(f, personal),
        unprocessed: !!(
          intake &&
          note &&
          !Object.keys(personal).length &&
          (intake.reply.text ||
            intake.reply.formatIssues?.length ||
            !Object.keys(result).length) &&
          isDeepStrictEqual(f, draft) &&
          !intake.reset &&
          part.multipleTrips === undefined &&
          !part.endDate
        ),
        letterOptions: part.letterOptions,
        changes: part.changes,
        questions: part.questions,
      };
    } catch (error) {
      const issue =
        error instanceof ReviewFailure && error.httpStatus === 402
          ? '助手账户余额不足，请联系管理员。请对照' +
            (note ? '补充说明' : q.guided ? '客户资料' : '所选消息') +
            '手动补齐表单。'
          : note
            ? '这次补充没能全部填入。可直接改表单，或在修改记录里点「再次使用」。'
            : q.guided
              ? '未能提取全部信息，请对照客户资料补充。'
              : '部分消息没能填入表单，请对照所选消息补充。';
      if (record) record.problem = issue;
      return {
        fields: merge(draft, personal),
        unprocessed: !!(q.guided && note),
        changes: [issue],
        // Earlier questions are already paired with this note in the history.
        // A failed request did not produce another assistant reply.
        questions: [],
      };
    }
  }

  private async fill(u: User, job: Job) {
    const { id, turn, payload } = job;
    const q = payload.start;
    const capture = this.records.begin(
      !job.previous ? 'extract' : job.note ? 'correct' : 'manual',
      {
        id,
        version: job.version,
        selection: {
          messages: q.messages,
          ...(q.guided && { guidedOriginal: payload.original[0] }),
          source: q.source,
          inquiryId: q.inquiryId,
        },
        requests: payload.requests,
      },
    );
    const record = capture?.data;
    if (record) {
      record.before = structuredClone(payload.fields);
      record.manual = structuredClone(job.patch);
    }
    try {
      const {
        fields: f,
        unprocessed,
        letterOptions,
        changes: notices,
        questions,
      } = await this.extract(u, job, record);
      const changes: string[] = notices;
      if (record) record.merged = structuredClone(f);
      return await this.db.transaction(async (m) => {
        const task = await this.lookup(m, u, id, true);
        if (task.state !== 'processing' || task.version !== job.version) {
          // The planner cancelled while the request was running. Discard the late result.
          if (capture && task.state === 'cancelled') {
            await this.records.finish(m, turn.id, turn.attempts, '', {
              ...capture,
              data: { stage: 'stopped' },
            });
          }
          return this.get(u, id, m);
        }
        const session = await this.chat.session(m, u, q.sessionId, true);
        if (session.archived) fail('会话已归档，请恢复后再核对');
        await this.checkAnswers(m, u, payload);
        const target = await this.access(m, u, q);
        const { config, catalog } = await this.site.snapshot(m, 'website');
        const patch = job.patch;
        const extracted = patch
          ? merge(
              f,
              patch.days && job.note
                ? mergeManualDays(payload.fields, f, patch)
                : patch,
            )
          : f;
        if (
          !target.existing &&
          (!job.previous ||
            (q.guided &&
              job.note &&
              !patch?.serviceDates &&
              !payload.fields.serviceDates))
        )
          normalizeServiceDates(extracted);
        if (q.source) {
          extracted.contactChannel =
            q.source.channel === 'mail' ? 'Email' : 'WhatsApp';
          const tracked = payload.sourceChannel?.acquisitionSource;
          if (tracked || !q.guided) {
            if (tracked && extracted.acquisitionSource !== tracked)
              changes.push('获客来源沿用工作台的追踪记录。');
            extracted.acquisitionSource = tracked ?? '';
          }
          if (q.source.channel === 'mail' && payload.sourceChannel)
            extracted.contactInfo = payload.sourceChannel.contactInfo;
        }
        if (record && !record.problem) record.stage = 'preview';
        const result = await preview(
          m,
          this.site,
          u,
          extracted,
          config,
          target,
          catalog,
          { changes, questions, receivedAt: payload.sourceChannel?.receivedAt },
        );
        if (q.guided) {
          // A suggested list is not an accepted destination scope. The planner
          // can adopt it, or explicitly clear the field and keep it empty.
          if (
            extracted.destinations === undefined &&
            result.destinationNames.length
          )
            result.changes.push(
              '询盘目的地还没填。可点「核对和修改」填入每日城市，也可留空。',
            );
          if (unprocessed)
            result.issues.push(
              '这次补充没能录入。请再说明一次，或点「查看已填信息」手动修改。',
            );
          if (
            patch &&
            ('plannedDays' in patch ||
              'startDate' in patch ||
              'serviceDates' in patch)
          )
            delete payload.endDate;
          if (
            payload.endDate &&
            extracted.startDate &&
            !extracted.serviceDates
          ) {
            const length =
              (Date.parse(payload.endDate) - Date.parse(extracted.startDate)) /
                86400000 +
              1;
            if (length !== extracted.plannedDays) {
              const message =
                '服务日期 ' +
                extracted.startDate +
                ' 至 ' +
                payload.endDate +
                ' 与服务天数不符，请确认实际服务日期。';
              result.issues.push(message);
              result.locations.push({ field: 'startDate', message });
            } else delete payload.endDate;
          }
          const removed =
            patch?.requirements !== undefined
              ? []
              : removedSummaryCities(
                  payload.fields,
                  extracted,
                  payload.pendingSummaryCities,
                );
          if (removed.length) {
            payload.pendingSummaryCities = removed;
            const message =
              '需求摘要还提到已移除的' +
              removed.join('、') +
              '，请核对相关服务需求。';
            result.issues.push(message);
            result.locations.push({ field: 'requirements', message });
          } else delete payload.pendingSummaryCities;
          if (payload.multipleTrips)
            result.issues.push('会话里有多次询价，请说明这次要录入哪一趟。');
          const pending = payload.pendingDays?.filter(
            (n) =>
              n <= result.plan.days.length &&
              !patch?.days?.some((d) => d.number === n),
          );
          if (pending?.length) {
            payload.pendingDays = pending;
            result.issues.push(
              pending.map((n) => 'D' + n).join('、') +
                ' 的城市更改未能与原文核对。请重新说明这几天的安排，或点「查看已填信息」修改。',
            );
          } else delete payload.pendingDays;
        }
        const reply = q.guided ? intakeReply(extracted, result) : '';
        if (q.guided) result.questions = result.issues.length ? [reply] : [];
        const unchanged =
          !!job.note && isDeepStrictEqual(extracted, payload.fields);
        if (unchanged) result.changes.unshift('这次补充后，表单内容没有变化。');
        if (record) {
          const {
            inquiry,
            plan,
            questions,
            issues,
            changes,
            locations,
            destinationNames,
          } = result;
          record.fields = extracted;
          record.preview = {
            inquiry,
            plan,
            questions,
            issues,
            changes,
            locations,
            destinationNames,
          };
        }
        const state = result.issues.length ? 'incomplete' : 'ready';
        const next = {
          ...payload,
          fields: extracted,
          previousFields: job.note
            ? patch
              ? merge(payload.fields, patch)
              : payload.fields
            : undefined,
          letterOptions:
            letterOptions ??
            (extracted.originalMessage === payload.fields.originalMessage
              ? payload.letterOptions
              : undefined),
          preview: result,
        };
        await m.query(
          'UPDATE website_ai_forms SET payload=$2,state=$3,questioned=questioned OR $4,updated_at=now() WHERE id=$1',
          [id, next, state, !!result.issues.length],
        );
        if (record && !record.problem) record.stage = 'done';
        await this.chat.finish(
          m,
          q.sessionId,
          turn,
          reply ||
            (result.issues.length
              ? '还有 ' + result.issues.length + ' 项要核对，请在预览里修改。'
              : unchanged
                ? '表单内容没有变化。'
                : '预览已更新。'),
          [],
          q.guided ? { intake: true, formId: id } : {},
          'done',
          capture,
        );
        return this.lookup(m, u, id);
      });
    } catch (error) {
      if (record) {
        if (record.stage === 'done') record.stage = 'preview';
        delete record.preview;
        delete record.fields;
      }
      await this.db.transaction(async (m) => {
        const [, updated] = await m.query<[unknown, number]>(
          "UPDATE website_ai_forms SET state=$3,payload=$4,version=version+1,updated_at=now() WHERE id=$1 AND version=$2 AND state='processing'",
          [
            id,
            job.version,
            job.previous?.state ?? 'cancelled',
            job.previous?.payload ?? null,
          ],
        );
        if (updated)
          await this.chat.finish(
            m,
            q.sessionId,
            turn,
            job.previous
              ? '更正失败，已保留上次预览。'
              : '核对失败，请重新发起。',
            [],
            {},
            'failed',
            capture,
          );
      });
      throw error;
    }
  }
  async change(u: User, id: string, input: unknown) {
    const q = read(
      z.discriminatedUnion('action', [
        z.strictObject({ version, action: z.literal('cancel') }),
        z.strictObject({ version, action: z.literal('move'), sessionId: uuid }),
        z
          .strictObject({
            version,
            action: z.literal('correct'),
            requestId: uuid,
            note: text.optional(),
            patch: manualPatch.optional(),
          })
          .refine(
            (v) => v.note || (v.patch && Object.keys(v.patch).length),
            '请补充说明或修改表单',
          ),
      ]),
      input,
    );
    const job = await this.db.transaction(async (m): Promise<Job | Task> => {
      const t = await this.lookup(m, u, id, true),
        p = t.payload;
      if (!p) fail('该任务已结束');
      if (q.action === 'correct' && p.requests.includes(q.requestId))
        return this.get(u, id, m);
      checkVersion(t.version, q.version);
      if (q.action === 'cancel') {
        if (t.state === 'processing')
          await m.query(
            "UPDATE website_ai_turns SET state='stopped',finished_at=now() WHERE id=$1 AND session_id=$2 AND state='running'",
            [p.requests.at(-1), t.session_id],
          );
        await m.query(
          "UPDATE website_ai_forms SET payload=NULL,state='cancelled',version=version+1,updated_at=now() WHERE id=$1",
          [id],
        );
        return this.lookup(m, u, id);
      }
      if (t.state === 'processing') fail('正在生成预览，请稍候');
      await this.models.enabled('assistant');
      const target = await this.access(m, u, p.start);
      await this.checkAnswers(m, u, p);
      if (q.action === 'move') {
        if (q.sessionId === t.session_id) fail('请选择另一会话', 400);
        const dest = await this.chat.session(m, u, q.sessionId, true);
        writable(dest);
        if (dest.intake !== !!p.start.guided)
          fail('请在相同模式的会话继续', 400);
        if (dest.intake && dest.rounds) fail('请使用空白询盘会话', 400);
        p.start.sessionId = q.sessionId;
        await m.query(
          'UPDATE website_ai_forms SET session_id=$2,payload=$3,version=version+1,updated_at=now() WHERE id=$1',
          [id, q.sessionId, p],
        );
        return this.lookup(m, u, id);
      }
      const session = await this.chat.session(m, u, t.session_id, true);
      const turn = await this.chat.reserve(
        m,
        session,
        q.requestId,
        q.note ?? '已修改表单',
        [],
        'form',
      );
      const payload = {
        ...p,
        corrections: q.note ? [...p.corrections, q.note] : p.corrections,
        ...(q.note &&
          p.preview?.questions.length && {
            questionsBefore: {
              ...p.questionsBefore,
              [p.corrections.length]: p.preview.questions,
            },
          }),
        requests: [...p.requests, q.requestId],
      };
      await m.query(
        "UPDATE website_ai_forms SET state='processing',payload=$2,version=version+1,updated_at=now() WHERE id=$1",
        [id, payload],
      );
      return {
        id,
        version: t.version + 1,
        turn,
        payload,
        note: q.note,
        patch: q.patch && editedFields(p.fields, q.patch),
        previous: t,
        calendar: inquiryCalendar(target.existing),
      };
    });
    return 'turn' in job ? this.fill(u, job) : job;
  }
  async confirm(u: User, id: string, input: unknown) {
    const q = read(
      z.strictObject({ version, confirm: z.literal(true) }),
      input,
    );
    return this.db.transaction(async (m) => {
      const task = await this.lookup(m, u, id, true);
      if (task.state === 'created') return this.get(u, id, m);
      const p = task.payload;
      checkVersion(task.version, q.version);
      if (!p?.preview || task.state !== 'ready' || p.preview.issues.length)
        fail('请先完成核对');
      await this.models.enabled('assistant');
      writable(await this.chat.session(m, u, task.session_id, true));
      await this.checkAnswers(m, u, p);
      const { plan, inquiry } = p.preview,
        src = p.start.source;
      const current = await one<{ version: number }>(
        m,
        "SELECT version FROM website_config_current WHERE business_unit='website' FOR SHARE",
      );
      checkVersion(current.version, plan.configVersion);
      const access = await this.access(m, u, p.start, true);
      let target = access.existing;
      if (inquiry.ownerId && inquiry.ownerId !== access.ownerId)
        fail('负责计调已变更，请重新核对');
      if (!target) {
        if (src) {
          const dto = { ...inquiry, version: src.version };
          const assistant = {
            manager: m,
            reportedSource: p.start.guided ? inquiry.acquisitionSource : '',
          };
          const created =
            src.channel === 'mail'
              ? await this.mail.createInquiry(
                  src.id,
                  src.messageId,
                  dto,
                  u,
                  assistant,
                )
              : await this.whatsapp.createInquiry(src.id, dto, u, assistant);
          if (!created.created) fail('来源已绑定，请重新核对');
          target = await this.site.inquiry(created.inquiryId, u, m);
        } else target = await this.site.create(inquiry, u, m);
      }
      if (
        target.ownerId !== access.ownerId ||
        target.businessUnit !== 'website'
      )
        fail('询盘归属已变化', 403);
      checkVersion(target.version, plan.inquiryVersion);
      const draft = await this.site.createItinerary(
        target.id,
        { ...plan, days: plan.days.map(cityDay) },
        u,
        m,
      );
      const result = {
        inquiryId: target.id,
        code: target.code,
        itineraryId: draft.id,
        itineraryCode: draft.code,
      };
      await m.query(
        "UPDATE website_ai_forms SET state='created',result=$2,payload=NULL,version=version+1,updated_at=now() WHERE id=$1",
        [id, result],
      );
      await this.records.saved(m, id, p.requests.at(-1)!, target, draft);
      const title = [
        (p.preview.destinationNames?.length
          ? p.preview.destinationNames
          : p.fields.destinations
        )?.join('、'),
        plan.serviceDates?.length
          ? plan.duration + ' 个服务日'
          : plan.duration + ' 天',
        plan.serviceDates?.length
          ? plan.serviceDates.slice(0, 3).join('、') +
            (plan.serviceDates.length > 3 ? '…' : '')
          : plan.startDate,
      ]
        .filter(Boolean)
        .join(' / ')
        .slice(0, 100);
      const [first] = await m.query<{ question: string }[]>(
        'SELECT question FROM website_ai_turns WHERE session_id=$1 AND seq=1',
        [task.session_id],
      );
      if (first && (p.start.guided || p.preview.destinationNames?.length)) {
        await m.query(
          'UPDATE website_ai_sessions SET title=$1,version=version+1,updated_at=now() WHERE id=$2 AND title=$3',
          [title, task.session_id, initialTitle(first.question)],
        );
      }
      return this.lookup(m, u, id);
    });
  }
}
