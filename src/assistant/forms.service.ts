import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { z } from 'zod';
import { isFullAdministrator } from '../auth/account-access';
import { WebsiteService } from '../website/website.service';
import { MailService } from '../mail/mail.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { Models } from './models.service';
import { Chat, writable } from './chat.service';
import { fields, merge, preview, prompt, type Fields } from './form-preview';
import {
  checkVersion,
  contactPattern,
  fail,
  namePattern,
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
  messages: z.array(uuid).min(1).max(100),
  inquiryId: uuid.optional(),
  ownerId: uuid.optional(),
  source: origin.optional(),
});
type Payload = {
  start: z.infer<typeof start>;
  original: string[];
  fields: Fields;
  preview: Awaited<ReturnType<typeof preview>>;
  corrections: string[];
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
function contacts(s: string) {
  const name = s
    .match(namePattern)
    ?.at(-1)
    ?.replace(
      /^(?:客户(?:姓名|称呼)?|联系人|客人姓名|姓名|customer|name|guest)\s*[:：]\s*/i,
      '',
    )
    .trim();
  const info = s
    .replace(/\d{4}-\d\d-\d\d/g, '')
    .replace(/(?:护照|证件|passport|身份证)\s*[:：#]?\s*[\w-]+/gi, '')
    .match(contactPattern)
    ?.filter((v) => !/^\d{4}-\d\d-\d\d$/.test(v))
    .join(' ');
  return {
    ...(name ? { customerName: name } : {}),
    ...(info ? { contactInfo: info } : {}),
  };
}
function managesWebsite(u: User) {
  return (
    isFullAdministrator(u) ||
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
    private mail: MailService,
    private whatsapp: WhatsappService,
  ) {}
  private async access(
    m: EntityManager,
    u: User,
    q: z.infer<typeof start>,
    lock = false,
  ) {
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
    if (src) {
      requireAction(u, src.channel + ':inquiry:create');
      const r =
        src.channel === 'mail'
          ? await this.mail.thread(src.id, u, m, lock)
          : await this.whatsapp.conversation(src.id, u, m, lock);
      if (!manager && r.ownerId !== u.id) fail('请先核对工作台归属', 403);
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
        await this.mail.original(m, src.id, src.messageId);
    }
    if (!q.inquiryId) {
      if (!ownerId) fail('请选择负责计调', 400);
      if (!manager) return { ownerId, owner: u.nickname };
      const owners = await this.site.owners(u, 'website', m);
      const selected = owners.find((o) => o.id === ownerId);
      if (!selected) fail('请选择启用的独立站计调', 400);
      return { ownerId, owner: selected.name };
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
  private lookup(m: EntityManager, u: User, id: string, lock = false) {
    return one<Task>(
      m,
      'SELECT * FROM website_ai_forms WHERE id=$1 AND owner_id=$2 AND identity_id=$3' +
        (lock ? ' FOR UPDATE' : ''),
      [id, u.id, u.identityId],
    );
  }
  async get(u: User, id: string, m = this.db.manager) {
    const task = await this.lookup(m, u, id);
    if (task.payload) await this.access(m, u, task.payload.start);
    if (task.result) {
      const r = await this.site.inquiry(task.result.inquiryId, u, m);
      if (
        r.businessUnit !== 'website' ||
        (!managesWebsite(u) && r.ownerId !== u.id)
      )
        fail('询盘已转交', 403);
    }
    return task;
  }
  async start(u: User, input: unknown) {
    const q = read(start, input);
    await this.models.enabled('assistant');
    return this.db.transaction(async (m) => {
      const s = await this.chat.session(m, u, q.sessionId, true);
      const exists = await m.query<unknown[]>(
        'SELECT id FROM website_ai_forms WHERE id=$1',
        [q.requestId],
      );
      if (exists.length) return this.get(u, q.requestId, m);
      writable(s);
      await this.access(m, u, q);
      const rows = await m.query<{ question: string }[]>(
        "SELECT question FROM website_ai_turns WHERE session_id=$1 AND id=ANY($2::uuid[]) AND kind='chat' AND state<>'running' ORDER BY seq",
        [s.id, q.messages],
      );
      if (rows.length !== q.messages.length)
        fail('请选择本人在当前会话发送的定稿，不能重复选择', 400);
      await m.query(
        "INSERT INTO website_ai_forms(id,session_id,owner_id,identity_id,state) VALUES ($1,$2,$3,$4,'incomplete')",
        [q.requestId, s.id, u.id, u.identityId],
      );
      return this.fill(
        m,
        u,
        q,
        rows.map((r) => r.question),
        [],
        [],
        {},
        q.requestId,
      );
    });
  }
  private async fill(
    m: EntityManager,
    u: User,
    q: z.infer<typeof start>,
    original: string[],
    corrections: string[],
    requests: string[],
    before: Fields,
    requestId: string,
    patch?: Fields,
  ) {
    const session = await this.chat.session(m, u, q.sessionId, true);
    const note = corrections.at(-1) ?? '核对所选定稿';
    const turn = await this.chat.reserve(
      m,
      session,
      requestId,
      note,
      [],
      'form',
    );
    let f = before;
    if (patch) f = merge(f, patch);
    else {
      const source = corrections.length ? note : original.join('\n');
      const groups = source.split(/\n(?=\s*(?:D(?:ay)?\s*\d+|第\s*\d+\s*天))/i);
      const chunks: string[] = [];
      for (const part of groups) {
        if (chunks.length && chunks.at(-1)!.length + part.length < 6000)
          chunks[chunks.length - 1] += '\n' + part;
        else chunks.push(part);
      }
      if (chunks.length > 20) fail('请拆分为不超过 20 段的定稿', 400);
      try {
        for (const part of chunks) {
          const parsed = await this.models.json(
            {
              feature: 'assistant',
              step: 'form',
              userId: u.id,
              sessionId: q.sessionId,
              turnId: turn.id,
            },
            prompt,
            {
              draft: corrections.length
                ? { ...before, customerName: undefined, contactInfo: undefined }
                : undefined,
              text: part,
            },
            fields.omit({ customerName: true, contactInfo: true }),
          );
          if (!corrections.length) {
            parsed.unresolved = [
              ...(f.unresolved ?? []),
              ...(parsed.unresolved ?? []),
            ];
            for (const d of parsed.days ?? [])
              if (f.days?.some((x) => x.number === d.number))
                parsed.unresolved.push('D' + d.number + ' 重复，请确认');
          }
          if (!corrections.length) {
            for (const key of [
              'country',
              'plannedDays',
              'startDate',
              'pax',
            ] as const) {
              if (
                f[key] != null &&
                parsed[key] != null &&
                f[key] !== parsed[key]
              )
                parsed.unresolved?.push(key + ' 在不同段落不一致，请核对');
            }
          }
          f = merge(f, { ...parsed, ...contacts(part) });
        }
      } catch {
        f = {
          ...f,
          unresolved: [
            ...(f.unresolved ?? []),
            '提取未完成，请对照定稿补齐或手动更正',
          ],
        };
      }
    }
    const target = await this.access(m, u, q);
    const p = await preview(m, this.site, u, f, target);
    const state = p.issues.length ? 'incomplete' : 'ready';
    const payload: Payload = {
      start: q,
      original,
      fields: f,
      preview: p,
      corrections,
      requests: [...requests, requestId],
    };
    await m.query(
      'UPDATE website_ai_forms SET payload=$2,state=$3,version=version+$4,questioned=questioned OR $5,updated_at=now() WHERE id=$1',
      [
        q.requestId,
        payload,
        state,
        corrections.length ? 1 : 0,
        !!p.issues.length,
      ],
    );
    await this.chat.finish(
      m,
      q.sessionId,
      turn,
      p.issues.length ? p.issues.join('。') : '请核对预览，确认后才会创建。',
    );
    return this.lookup(m, u, q.requestId);
  }
  async change(u: User, id: string, input: unknown) {
    const q = read(
      z.discriminatedUnion('action', [
        z.strictObject({ version, action: z.literal('cancel') }),
        z.strictObject({ version, action: z.literal('move'), sessionId: uuid }),
        z.strictObject({
          version,
          action: z.literal('correct'),
          requestId: uuid,
          note: text,
          patch: fields.optional(),
        }),
      ]),
      input,
    );
    return this.db.transaction(async (m) => {
      const t = await this.lookup(m, u, id, true),
        p = t.payload;
      if (!p) fail('该任务已结束');
      if (q.action === 'correct' && p.requests.includes(q.requestId))
        return this.get(u, id, m);
      checkVersion(t.version, q.version);
      if (q.action === 'cancel') {
        await m.query(
          "UPDATE website_ai_forms SET payload=NULL,state='cancelled',version=version+1,updated_at=now() WHERE id=$1",
          [id],
        );
        return this.lookup(m, u, id);
      }
      await this.models.enabled('assistant');
      await this.access(m, u, p.start);
      if (q.action === 'move') {
        if (q.sessionId === t.session_id) fail('请选择另一会话', 400);
        writable(await this.chat.session(m, u, q.sessionId, true));
        p.start.sessionId = q.sessionId;
        await m.query(
          'UPDATE website_ai_forms SET session_id=$2,payload=$3,version=version+1,updated_at=now() WHERE id=$1',
          [id, q.sessionId, p],
        );
        return this.lookup(m, u, id);
      }
      return this.fill(
        m,
        u,
        p.start,
        p.original,
        [...p.corrections, q.note],
        p.requests,
        p.fields,
        q.requestId,
        q.patch,
      );
    });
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
      if (!p || task.state !== 'ready' || p.preview.issues.length)
        fail('请先完成核对');
      await this.models.enabled('assistant');
      writable(await this.chat.session(m, u, task.session_id, true));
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
          const created =
            src.channel === 'mail'
              ? await this.mail.createInquiry(src.id, src.messageId, dto, u, m)
              : await this.whatsapp.createInquiry(src.id, dto, u, m);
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
      const draft = await this.site.createItinerary(target.id, plan, u, m);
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
      return this.lookup(m, u, id);
    });
  }
}
