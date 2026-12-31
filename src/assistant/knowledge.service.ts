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
const nextState = {
  edit: 'draft',
  submit: 'submitted',
  approve: 'approved',
  return: 'returned',
  publish: 'published',
  disable: 'disabled',
  recheck: 'review',
} as const;

type BatchAction = 'submit' | 'approve' | 'publish';
const batchInput = z.strictObject({
  items: z
    .array(
      z.strictObject({ id: uuid.transform((id) => id.toLowerCase()), version }),
    )
    .min(1)
    .max(100)
    .refine(
      (items) => new Set(items.map((item) => item.id)).size === items.length,
    ),
});
function validForPublish(a: Article, day: string) {
  return Boolean(a.checkedOn && (!a.validTo || a.validTo >= day));
}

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
        entryId: uuid.optional(),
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
      : `SELECT e.id,e.version,e.owner_id,e.reason,e.published,e.updated_at,
          ${q.view === 'review' ? "(SELECT max(r.created_at) FROM website_kb_history r WHERE r.entry_id=e.id AND r.action='submit') AS submitted_at," : ''}
          coalesce(e.draft,h.content) content,
          EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(e.draft,h.content)->'parts') source(id)
                  WHERE NOT EXISTS (SELECT 1 FROM website_kb_parts p WHERE p.id=source.id::uuid AND p.body IS NOT NULL)) AS "sourceMissing",
          case when h.content->>'validTo'<$4 AND e.draft IS NULL THEN 'review' ELSE e.state END state FROM website_kb_entries e LEFT JOIN website_kb_history h ON h.entry_id=e.id AND h.version=e.published WHERE ($5::uuid IS NULL OR e.owner_id=$5)
          ${q.view === 'review' ? "AND e.state <> 'draft'" : ''}`;
    return queryPage<{ id: string; state: string; content: Article }>(
      this.db,
      q,
      `SELECT * FROM (${entries}) entry WHERE ($1::text IS NULL OR state=$1)
       AND ($3::uuid IS NULL OR id=$3)
       AND ($2::text IS NULL OR position(lower($2) in lower(concat_ws(' ',content->>'title',
        (SELECT string_agg(word,' ' ORDER BY n) FROM jsonb_array_elements_text(content->'keywords') WITH ORDINALITY AS k(word,n)),content->>'body')))>0)`,
      [
        q.state || null,
        q.keyword || null,
        q.entryId ?? null,
        ...(live ? [] : [today(), q.view === 'mine' ? u.id : null]),
      ],
      // Approval must not move the reviewed rows off the current page.
      q.view === 'review'
        ? 'submitted_at DESC NULLS LAST,id'
        : live
          ? 'id'
          : 'updated_at DESC,id',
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
  async batch(u: User, action: BatchAction, input: unknown) {
    requireAction(u, 'website:knowledge:' + actions[action]);
    const { items } = read(batchInput, input);
    const failed: { id: string; message: string }[] = [];
    const saved = await this.db.transaction(async (m) => {
      // Lock in a consistent order across overlapping requests. Only read the owner's drafts on submit.
      const rows = await m.query<(Entry & { reviewDay: string })[]>(
        `SELECT e.id,e.version,e.state,coalesce(e.draft,h.content) AS draft,
                to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS "reviewDay"
         FROM website_kb_entries e LEFT JOIN website_kb_history h ON h.entry_id=e.id AND h.version=e.published
         WHERE e.id=ANY($1::uuid[]) AND ($2::uuid IS NULL OR e.owner_id=$2)
         ORDER BY e.id FOR UPDATE OF e`,
        [items.map((i) => i.id), action === 'submit' ? u.id : null],
      );
      const byId = new Map(rows.map((row) => [row.id, row]));
      const parts = rows.flatMap((row) => row.draft?.parts ?? []);
      const available = new Set(
        parts.length
          ? (
              await m.query<{ id: string }[]>(
                'SELECT id FROM website_kb_parts WHERE id=ANY($1::uuid[]) AND body IS NOT NULL ORDER BY id FOR SHARE',
                [parts],
              )
            ).map((p) => p.id)
          : [],
      );
      const changes: { id: string; version: number; content: Article }[] = [];
      for (const { id, version } of items) {
        const row = byId.get(id);
        const draft = row?.draft;
        if (!row) failed.push({ id, message: '记录不存在或已不可访问' });
        else if (row.version !== version)
          failed.push({ id, message: '内容已变化，请重新核对' });
        else if (!draft || !allowed[action].includes(row.state))
          failed.push({ id, message: '当前状态不能进行此操作' });
        else if (action === 'publish' && !validForPublish(draft, row.reviewDay))
          failed.push({ id, message: '请先重新核实有效期及核实日' });
        else {
          const ids = draft.parts.map((part) => part.toLowerCase());
          if (
            new Set(ids).size !== ids.length ||
            ids.some((part) => !available.has(part))
          ) {
            failed.push({ id, message: '来源已移除或重复，请重新核实' });
            continue;
          }
          const content =
            action === 'approve'
              ? { ...draft, checkedOn: row.reviewDay }
              : draft;
          changes.push({ id, version, content });
        }
      }
      if (!changes.length) return changes;
      const history = await m.query<{ entry_id: string }[]>(
        `WITH changed AS (
          UPDATE website_kb_entries e SET state=$2,version=e.version+1,reason='',updated_at=now(),
            published=CASE WHEN $3='publish' THEN e.version+1 ELSE e.published END,
            draft=CASE WHEN $3='publish' THEN NULL ELSE v.content END
          FROM jsonb_to_recordset($1::jsonb) AS v(id uuid,version int,content jsonb)
          WHERE e.id=v.id AND e.version=v.version RETURNING e.id,e.version,v.content
        ) INSERT INTO website_kb_history(entry_id,version,action,actor,content)
          SELECT id,version,$3,$4,content FROM changed RETURNING entry_id`,
        [JSON.stringify(changes), nextState[action], action, u.id],
      );
      if (history.length !== changes.length) fail('内容已变化，请重新核对');
      return changes;
    });
    const pending =
      action === 'publish' && saved.length
        ? await this.indexPublished(saved)
        : 0;
    return { completed: saved.length, failed, pending };
  }

  private async indexPublished(
    rows: { id: string; version: number; content: Article }[],
  ) {
    // Publication has committed. A slow or unavailable embedding service must not trigger a repeat write.
    const settings = await this.models.current().catch(() => null);
    if (!settings) return rows.length;
    if (!settings.vectors) return 0;
    const deadline = Date.now() + 35000;
    const queue = this.models.indexBatches(
      settings,
      rows.map((row) => ({
        id: row.id,
        version: row.version + 1,
        body: indexText(row.content),
      })),
    );
    let pending = rows.length;
    const worker = async () => {
      while (Date.now() < deadline) {
        const batch = queue.next().value;
        if (!batch) return;
        try {
          await this.models.indexBatch(settings, batch);
          pending -= batch.length;
        } catch {
          // Report unindexed revisions in the response.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker));
    return pending;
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
        if (!validForPublish(draft, r.reviewDay))
          fail('请先重新核实有效期及核实日');
        await this.sources(m, draft);
        published = r.version + 1;
      }
      await m.query(
        'INSERT INTO website_kb_history(entry_id,version,action,actor,content) VALUES ($1,$2,$3,$4,$5)',
        [id, r.version + 1, action, u.id, draft],
      );
      return one<Entry>(
        m,
        'WITH saved AS (UPDATE website_kb_entries SET state=$2,version=version+1,published=$3,draft=$4,reason=$5,updated_at=now() WHERE id=$1 RETURNING *) SELECT * FROM saved',
        [
          id,
          nextState[action],
          published,
          action === 'publish' ? null : draft,
          q.reason,
        ],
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
          .indexBatch(s, [
            { id, version: e.version, body: indexText(h.content) },
          ])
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
