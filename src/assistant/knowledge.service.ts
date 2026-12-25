import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { z } from 'zod';
import { today } from '../website/catalog.schema';
import { Models, indexText, liveEntries } from './models.service';
import {
  checkVersion,
  fail,
  one,
  paging,
  queryPage,
  read,
  requireAction,
  text,
  uuid,
  version,
  type User,
} from './shared';
export const article = z
  .strictObject({
    title: text.max(200),
    body: text,
    category: text.max(100),
    keywords: z.array(text.max(100)).max(50).default([]),
    resources: z.array(uuid).max(100).default([]),
    parts: z.array(uuid).max(200).default([]),
    conditions: z.string().max(2000).default(''),
    months: z.array(z.int().min(1).max(12)).max(12).default([]),
    source: text.max(500),
    checkedOn: z.iso.date().optional(),
    validFrom: z.iso.date().optional(),
    validTo: z.iso.date().optional(),
  })
  .refine(
    (a) =>
      (!a.validFrom || !a.validTo || a.validFrom <= a.validTo) &&
      (!a.checkedOn || a.checkedOn <= today()),
    '请核对日期',
  );
export type Article = z.infer<typeof article>;
type Entry = {
  id: string;
  owner_id: string;
  version: number;
  published: number | null;
  draft: Article | null;
  state: string;
  reason: string;
};
export const actions = {
  edit: 'edit',
  submit: 'edit',
  approve: 'review',
  return: 'review',
  publish: 'publish',
  disable: 'disable',
  recheck: 'review',
} as const;
function canViewReview(u: Pick<User, 'permissions'>) {
  return ['review', 'publish', 'disable'].some((a) =>
    u.permissions.includes('website:knowledge:' + a),
  );
}

@Injectable()
export class Knowledge {
  constructor(
    private db: DataSource,
    private models: Models,
  ) {}
  async list(u: User, input: unknown) {
    const q = read(
      z.strictObject({
        ...paging,
        keyword: z.string().max(100).optional(),
        view: z.enum(['live', 'mine', 'review']).default('live'),
        state: z.string().max(20).optional(),
      }),
      input,
    );
    if (q.view === 'review' && !canViewReview(u)) fail('没有审核权限', 403);
    if (q.view === 'mine') requireAction(u, 'website:knowledge:edit');
    const live = q.view === 'live';
    const entries = live
      ? `SELECT *, 'published' as state FROM (${liveEntries}) e WHERE coalesce((content->>'validFrom')::date,'-infinity') <= (now() at time zone 'Asia/Shanghai')::date`
      : `SELECT e.id,e.version,e.owner_id,e.reason,e.published,e.updated_at,coalesce(e.draft,h.content) content,
          EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(e.draft,h.content)->'parts') source(id)
                  WHERE NOT EXISTS (SELECT 1 FROM website_kb_parts p WHERE p.id=source.id::uuid AND p.body IS NOT NULL)) AS "sourceMissing",
          case when h.content->>'validTo'<$3 AND e.draft IS NULL THEN 'review' ELSE e.state END state FROM website_kb_entries e LEFT JOIN website_kb_history h ON h.entry_id=e.id AND h.version=e.published WHERE ($4::uuid IS NULL OR e.owner_id=$4)`;
    return queryPage<{ id: string; state: string; content: Article }>(
      this.db,
      q,
      `SELECT * FROM (${entries}) entry WHERE ($1::text IS NULL OR state=$1)
       AND ($2::text IS NULL OR position(lower($2) in lower(concat_ws(' ',content->>'title',
        (SELECT string_agg(word,' ' ORDER BY n) FROM jsonb_array_elements_text(content->'keywords') WITH ORDINALITY AS k(word,n)),content->>'body')))>0)`,
      [
        q.state || null,
        q.keyword || null,
        ...(live ? [] : [today(), q.view === 'mine' ? u.id : null]),
      ],
      live ? 'id' : 'updated_at DESC,id',
    );
  }
  // Resolve only the visible page. A reader without draft access may still
  // see a previous published version while an editor revises the entry.
  async forCandidates(u: Pick<User, 'id' | 'permissions'>, ids: string[]) {
    type Visible = { id: string; state: string; content: Article };
    if (!ids.length) return new Map<string, Visible>();
    const entries = await this.db.query<Visible[]>(
      `WITH versions AS (
         SELECT e.id, e.state, e.draft, h.content AS published,
                ($2::boolean OR e.owner_id IS NOT DISTINCT FROM $3::uuid) AS can_read_draft
         FROM website_kb_entries e
         LEFT JOIN website_kb_history h ON h.entry_id=e.id AND h.version=e.published
         WHERE e.id=ANY($1::uuid[])
       )
       SELECT id, CASE
           WHEN NOT can_read_draft THEN 'published'
           WHEN draft IS NULL AND published->>'validTo'<$4 THEN 'review'
           ELSE state END AS state,
         CASE WHEN can_read_draft THEN coalesce(draft,published) ELSE published END AS content
       FROM versions
       WHERE can_read_draft OR (published IS NOT NULL
         AND coalesce(published->>'validFrom','')<=$4
         AND coalesce(published->>'validTo','9999-12-31')>=$4)`,
      [
        ids,
        canViewReview(u),
        u.permissions.includes('website:knowledge:edit') ? u.id : null,
        today(),
      ],
    );
    return new Map(entries.map((e) => [e.id, e]));
  }
  async history(u: User, id: string) {
    const e = await one<Entry>(
      this.db.manager,
      'SELECT * FROM website_kb_entries WHERE id=$1',
      [id],
    );
    if (e.owner_id !== u.id) requireAction(u, 'website:knowledge:review');
    else requireAction(u, 'website:knowledge:edit');
    return this.db.query<unknown[]>(
      'SELECT * FROM website_kb_history WHERE entry_id=$1 ORDER BY version DESC',
      [id],
    );
  }
  async sources(m: EntityManager, a: Article) {
    const parts = await m.query<unknown[]>(
      'SELECT id FROM website_kb_parts WHERE id=ANY($1::uuid[]) AND body IS NOT NULL FOR SHARE',
      [a.parts],
    );
    if (parts.length !== a.parts.length) fail('来源已移除或重复，请重新核实');
  }
  async create(u: User, input: unknown, m?: EntityManager) {
    const a = read(article, input);
    if (!m)
      return this.db.transaction((tx): Promise<Entry> => this.create(u, a, tx));
    if (a.parts.length) requireAction(u, 'website:knowledge:review');
    await this.sources(m, a);
    const e = await one<Entry>(
      m,
      "INSERT INTO website_kb_entries(owner_id,draft,state) VALUES($1,$2,'draft') RETURNING *",
      [u.id, a],
    );
    await m.query(
      "INSERT INTO website_kb_history(entry_id,version,action,actor,content) VALUES ($1,1,'create',$2,$3)",
      [e.id, u.id, a],
    );
    return e;
  }
  async change(
    u: User,
    id: string,
    action: keyof typeof actions,
    input: unknown,
  ) {
    requireAction(u, 'website:knowledge:' + actions[action]);
    const q = read(
      z.strictObject({
        version,
        content: article.optional(),
        reason: z.string().max(1000).default(''),
      }),
      input,
    );
    const e = await this.db.transaction(async (m) => {
      // Use the same transaction timestamp as website_kb_history.created_at.
      const r = await one<Entry & { reviewDay: string }>(
        m,
        `SELECT *, to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS "reviewDay"
         FROM website_kb_entries WHERE id=$1 FOR UPDATE`,
        [id],
      );
      checkVersion(r.version, q.version);
      if ((action === 'submit' || action === 'edit') && r.owner_id !== u.id)
        requireAction(u, 'website:knowledge:review');
      const last = r.published
        ? (
            await one<{ content: Article }>(
              m,
              'SELECT content FROM website_kb_history WHERE entry_id=$1 AND version=$2',
              [id, r.published],
            )
          ).content
        : null;
      let draft = r.draft ?? last,
        published = r.published;
      const allowed: Record<string, string[]> = {
        edit: [
          'draft',
          'returned',
          'review',
          'disabled',
          'published',
          'submitted',
          'approved',
        ],
        submit: ['draft', 'returned', 'review'],
        approve: ['submitted'],
        return: ['submitted', 'approved'],
        publish: ['approved'],
        disable: [
          'published',
          'approved',
          'submitted',
          'draft',
          'returned',
          'review',
        ],
        recheck: ['published', 'disabled', 'review'],
      };
      if (!allowed[action].includes(r.state) || !draft)
        fail('当前状态不能进行此操作');
      if (action === 'edit') {
        if (!q.content) fail('缺少草稿正文', 400);
        if (JSON.stringify(q.content.parts) !== JSON.stringify(draft.parts)) {
          requireAction(u, 'website:knowledge:review');
          if (draft.parts.length && !q.content.parts.length)
            fail('请先选择新的来源片段', 400);
          await this.sources(m, q.content);
        }
        draft = q.content;
      }
      if (action === 'submit' || action === 'approve')
        await this.sources(m, draft);
      if (action === 'approve') draft = { ...draft, checkedOn: r.reviewDay };
      if (action === 'return' && !q.reason.trim()) fail('请填写退回原因', 400);
      if (action === 'disable' || action === 'recheck') published = null;
      if (action === 'publish') {
        if (!draft.checkedOn || (draft.validTo && draft.validTo < today()))
          fail('请先重新核实有效期及核实日');
        await this.sources(m, draft);
        published = r.version + 1;
      }
      const state = {
        edit: 'draft',
        submit: 'submitted',
        approve: 'approved',
        return: 'returned',
        publish: 'published',
        disable: 'disabled',
        recheck: 'review',
      }[action];
      await m.query(
        'INSERT INTO website_kb_history(entry_id,version,action,actor,content) VALUES ($1,$2,$3,$4,$5)',
        [id, r.version + 1, action, u.id, draft],
      );
      return one<Entry>(
        m,
        'WITH saved AS (UPDATE website_kb_entries SET state=$2,version=version+1,published=$3,draft=$4,reason=$5,updated_at=now() WHERE id=$1 RETURNING *) SELECT * FROM saved',
        [id, state, published, action === 'publish' ? null : draft, q.reason],
      );
    });
    if (action === 'publish') {
      const s = await this.models.current();
      if (s.vectors) {
        const h = await one<{ content: Article }>(
          this.db.manager,
          'SELECT content FROM website_kb_history WHERE entry_id=$1 AND version=$2',
          [id, e.version],
        );
        const ok = await this.models
          .index(s, id, e.version, indexText(h.content))
          .then(
            () => true,
            () => false,
          );
        return { ...e, indexed: ok };
      }
    }
    return e;
  }
}
