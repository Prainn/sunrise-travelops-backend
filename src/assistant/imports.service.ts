import { isDeepStrictEqual } from 'node:util';
import { Injectable, StreamableFile } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { z } from 'zod';
import type { InquiryDocumentFile } from '../inquiries/parse-inquiry-document';
import { WebsiteService } from '../website/website.service';
import { article, Knowledge } from './knowledge.service';
import { Models } from './models.service';
import {
  extractionInput,
  extractionWarning,
  extractionPrompt,
  extractionResponse,
  extractPart,
} from './extraction';
import { segments } from './files';
import {
  checkVersion,
  fail,
  mask,
  one,
  queryPage,
  paging,
  read,
  requireAction,
  text,
  uuid,
  version,
  type User,
} from './shared';
const kind = z.enum(['resource', 'knowledge', 'question', 'archive']);
const suggestion = z.object({
  kind,
  title: text.max(200),
  body: text,
  category: z.string().default(''),
  target: z.string().default(''),
  field: z.string().default(''),
  value: z.string().default(''),
  conditions: z.string().default(''),
});
const change = z.strictObject({
  action: z.enum(['create', 'update']),
  group: z.enum([
    'cities',
    'attractions',
    'hotels',
    'routes',
    'journeys',
    'places',
    'trains',
  ]),
  record: z.record(z.string(), z.unknown()),
  profile: z.record(z.string(), z.unknown()).optional(),
});
const selected = z.strictObject({ id: uuid, version });
type Candidate = {
  id: string;
  part_id: string;
  result_id: string | null;
  knowledgeState?: string;
  kind: string;
  version: number;
  state: string;
  config_version: number;
  content: z.infer<typeof suggestion> & { evidence?: string };
};
type Part = {
  id: string;
  body: string;
  location: string;
  state: string;
  warning: string;
};
type Snapshot = Awaited<ReturnType<WebsiteService['snapshot']>>;
function match(snapshot: Snapshot, content: z.infer<typeof suggestion>) {
  const q = content.target.toLowerCase().trim();
  if (!q) return [];
  return (
    [
      'cities',
      'attractions',
      'hotels',
      'routes',
      'places',
      'journeys',
      'trains',
    ] as const
  )
    .flatMap((group) => {
      const rows: {
        id: string;
        nameZh?: string;
        nameEn?: string;
        number?: string;
        aliases?: string[];
      }[] =
        group === 'places' || group === 'journeys' || group === 'trains'
          ? snapshot.catalog[group]
          : snapshot.config[group];
      return rows
        .filter((r) =>
          [
            r.nameZh,
            r.nameEn,
            r.number,
            ...(r.aliases ?? []),
            ...((
              snapshot.catalog[group].find((p) => p.id === r.id) as
                { aliases?: string[] } | undefined
            )?.aliases ?? []),
          ].some((n) => n?.toLowerCase() === q),
        )
        .map((record) => ({
          group,
          record,
          profile: snapshot.catalog[group].find((p) => p.id === record.id),
        }));
    })
    .slice(0, 20);
}
@Injectable()
export class Imports {
  constructor(
    private db: DataSource,
    private models: Models,
    private site: WebsiteService,
    private knowledge: Knowledge,
  ) {}
  async upload(u: User, file: InquiryDocumentFile) {
    await this.models.enabled('imports');
    const parts = await segments(file),
      digest = createHash('sha256').update(file.buffer).digest('hex');
    return this.db.transaction(async (m) => {
      const [newFile] = await m.query<{ id: string }[]>(
        `INSERT INTO website_kb_files(owner_id,digest,filename,original) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,
        [u.id, digest, mask(file.originalname), file.buffer],
      );
      if (!newFile)
        return {
          ...(await one<{ id: string }>(
            m,
            'SELECT id FROM website_kb_files WHERE digest=$1 AND original IS NOT NULL',
            [digest],
          )),
          duplicate: true,
        };
      await m.query(
        `INSERT INTO website_kb_parts(file_id,ordinal,location,body,warning,state) SELECT $1,ordinality,p->>'location',p->>'body',p->>'warning',CASE WHEN p->>'warning'='' THEN 'new' ELSE 'skipped' END FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS x(p,ordinality)`,
        [newFile.id, JSON.stringify(parts)],
      );
      return { ...newFile, duplicate: false };
    });
  }
  private requireSources(u: User) {
    requireAction(u, 'website:knowledge:list');
    if (
      !['import', 'review', 'download'].some((k) =>
        u.permissions.includes('website:knowledge:' + k),
      )
    )
      fail('无来源阅读权限', 403);
  }
  async files(u: User, input: unknown) {
    this.requireSources(u);
    const q = read(z.strictObject(paging), input);
    return queryPage(
      this.db,
      q,
      'SELECT id,filename,created_at,original IS NULL AS removed FROM website_kb_files',
      [],
      'created_at DESC,id',
    );
  }
  async parts(u: User, id: string, input: unknown) {
    const q = read(
      z.strictObject({
        ...paging,
        kind: kind.optional(),
        state: z.string().optional(),
      }),
      input,
    );
    this.requireSources(u);
    await one(this.db.manager, 'SELECT id FROM website_kb_files WHERE id=$1', [
      id,
    ]);
    const visible = `c.part_id=p.id AND p.body IS NOT NULL AND c.state IN ('pending','ignored','drafted','saved')
       AND ($2::text IS NULL OR CASE WHEN c.state='drafted' THEN 'knowledge' ELSE c.kind END=$2)`;
    const page = await queryPage<Part & { candidates: Candidate[] }>(
      this.db,
      q,
      `SELECT p.id,p.file_id,p.ordinal,p.location,p.body,p.warning,p.state,coalesce((SELECT jsonb_agg(c ORDER BY c.id) FROM website_kb_candidates c WHERE ${visible}),'[]') candidates
       FROM website_kb_parts p WHERE file_id=$1 AND ($3::text IS NULL OR p.state=$3)
       AND ($2 IS NULL OR EXISTS(SELECT 1 FROM website_kb_candidates c WHERE ${visible}))`,
      [id, q.kind, q.state],
      'ordinal',
    );
    const ids = new Set<string>();
    for (const row of page.list) {
      // A merged entry is shown once per source part, never across parts.
      const seen = new Set<string>();
      row.candidates = row.candidates.filter((c) => {
        if (c.state !== 'drafted' || !c.result_id) return true;
        if (seen.has(c.result_id)) return false;
        seen.add(c.result_id);
        ids.add(c.result_id);
        return true;
      });
    }
    const linked = await this.knowledge.forCandidates(u, [...ids]);
    const current = u.permissions.includes('website:config:list')
      ? await this.site.snapshot(this.db.manager, 'website')
      : null;
    const previous = new Map<number, Snapshot>();
    for (const row of page.list) {
      if (row.body) row.body = mask(row.body);
      row.location = mask(row.location);
      for (const c of row.candidates) {
        if (c.state === 'drafted') {
          c.kind = 'knowledge';
          const entry = c.result_id && linked.get(c.result_id);
          if (entry && entry.content?.title && entry.content.body) {
            const { title, body, conditions, category } = entry.content;
            c.knowledgeState = entry.state;
            c.content = {
              kind: 'knowledge',
              evidence: c.content.evidence,
              title,
              body,
              conditions,
              category,
              target: '',
              field: '',
              value: '',
            };
          } else {
            c.content.kind = 'knowledge';
          }
          continue;
        }
        if (!current || !row.body || c.kind !== 'resource') continue;
        if (!previous.has(c.config_version))
          previous.set(
            c.config_version,
            await this.site.snapshot(
              this.db.manager,
              'website',
              c.config_version,
            ),
          );
        const existing = match(current, c.content);
        Object.assign(c, {
          original: match(previous.get(c.config_version)!, c.content),
          current: existing,
          comparison: !existing.length
            ? 'new'
            : existing.length > 1
              ? 'ambiguous'
              : c.content.value &&
                  JSON.stringify(existing).includes(
                    JSON.stringify(c.content.value),
                  )
                ? 'possibleDuplicate'
                : 'compare',
        });
      }
    }
    return { ...page, configVersion: current?.config.version };
  }
  async download(id: string) {
    const r = await one<{ original: Buffer; filename: string }>(
      this.db.manager,
      'SELECT original,filename FROM website_kb_files WHERE id=$1 AND original IS NOT NULL',
      [id],
    );
    return new StreamableFile(r.original, {
      type: 'application/octet-stream',
      disposition:
        "attachment; filename*=UTF-8''" + encodeURIComponent(r.filename),
    });
  }
  async remove(u: User, id: string, input: unknown) {
    read(z.strictObject({ confirm: z.literal(true) }), input);
    return this.db.transaction(async (m) => {
      await one(
        m,
        'SELECT id FROM website_kb_files WHERE id=$1 AND original IS NOT NULL FOR UPDATE',
        [id],
      );
      const list = await m.query<{ id: string }[]>(
          'SELECT id FROM website_kb_parts WHERE file_id=$1 FOR UPDATE',
          [id],
        ),
        ids = list.map((p) => p.id);
      await m.query('UPDATE website_kb_files SET original=NULL WHERE id=$1', [
        id,
      ]);
      await m.query(
        "UPDATE website_kb_parts SET body=NULL,state='skipped',extraction_started_at=NULL WHERE file_id=$1",
        [id],
      );
      await m.query(
        "UPDATE website_kb_candidates SET content='{}',state=CASE WHEN state='pending' THEN 'removed' ELSE state END WHERE part_id=ANY($1::uuid[])",
        [ids],
      );
      await m.query(
        `WITH stopped AS (UPDATE website_kb_entries e SET published=NULL,draft=coalesce(e.draft,h.content),state='review',version=e.version+1,reason='原件已移除',updated_at=now() FROM website_kb_history h WHERE h.entry_id=e.id AND e.published=h.version AND h.content->'parts' ?| $1::text[] RETURNING e.id,e.version,e.draft)
 INSERT INTO website_kb_history(entry_id,version,actor,action,content) SELECT id,version,$2,'sourceRemoved',draft FROM stopped`,
        [ids, u.id],
      );
      await m.query(
        "DELETE FROM website_kb_vectors v USING website_kb_history h WHERE v.entry_id=h.entry_id AND v.version=h.version AND h.content->'parts' ?| $1::text[]",
        [ids],
      );
      return { id, removed: true };
    });
  }
  async extract(u: User, id: string, input: unknown) {
    const { parts } = read(
      z.strictObject({ parts: z.array(uuid).min(1).max(20) }),
      input,
    );
    await this.models.enabled('imports');
    // The model times out in 55 seconds. An abandoned claim is retryable after two minutes.
    const rows = await this.db.transaction(async (m) => {
      const selected = await m.query<Part[]>(
        'SELECT id,body,state,warning FROM website_kb_parts WHERE file_id=$1 AND id=ANY($2::uuid[]) ORDER BY ordinal FOR UPDATE',
        [id, parts],
      );
      if (selected.length !== parts.length) fail('选区有重复或已失效', 400);
      const [claimed] = await m.query<
        [{ id: string; extraction_started_at: Date }[], number]
      >(
        `UPDATE website_kb_parts SET extraction_started_at=statement_timestamp()
         WHERE file_id=$1 AND id=ANY($2::uuid[]) AND state IN ('new','failed') AND body IS NOT NULL
         AND (extraction_started_at IS NULL OR extraction_started_at<now()-interval '2 minutes')
         RETURNING id,extraction_started_at`,
        [id, parts],
      );
      const claims = new Map(
        claimed.map((x) => [x.id, x.extraction_started_at]),
      );
      return selected.map((r) => ({ ...r, claim: claims.get(r.id) }));
    });
    const active = rows.filter((r) => r.claim);
    const results = rows
      .filter((r) => !r.claim)
      .map((r) => ({
        id: r.id,
        state: 'skipped',
        reason: r.warning || '已处理或正在提取',
      }));
    if (!active.length) return { id, results };
    const out = await this.models
      .json(
        { feature: 'knowledge', userId: u.id, step: 'extract' },
        extractionPrompt,
        active.map((r, i) => extractionInput(r.body, i)),
        extractionResponse,
      )
      .catch(() => null);
    return this.db.transaction(async (m) => {
      const { config } = await this.site.snapshot(m, 'website');
      for (const [i, p] of active.entries()) {
        const items = extractPart(out, i, p.body);
        const state = !items ? 'failed' : items.length ? 'done' : 'skipped';
        const warning = extractionWarning(p.body, items);
        const [, updated] = await m.query<[unknown, number]>(
          `UPDATE website_kb_parts SET state=$2, warning=$3,extraction_started_at=NULL
          WHERE id=$1 AND extraction_started_at=$4 AND body IS NOT NULL AND state IN ('new','failed')`,
          [p.id, state, warning, p.claim],
        );
        if (!updated) {
          results.push({
            id: p.id,
            state: 'skipped',
            reason: '原文已移除或已重新提取',
          });
          continue;
        }
        await m.query(
          `INSERT INTO website_kb_candidates(part_id,kind,content,config_version) SELECT $1,item->>'kind',item,$2 FROM jsonb_array_elements($3::jsonb) item`,
          [
            p.id,
            config.version,
            JSON.stringify(
              (items ?? []).map((item) => ({
                ...suggestion.parse(item),
                evidence: item.evidence,
              })),
            ),
          ],
        );
        results.push({
          id: p.id,
          state,
          reason: state === 'failed' ? '提取未完成，请缩小选区后重试' : warning,
        });
      }
      return { id, results };
    });
  }
  private async lock(
    m: EntityManager,
    id: string,
    items: z.infer<typeof selected>[],
  ) {
    const records = await m.query<Candidate[]>(
      `SELECT c.* FROM website_kb_candidates c JOIN website_kb_parts p ON p.id=c.part_id WHERE p.file_id=$1 AND p.body IS NOT NULL AND c.id=ANY($2::uuid[]) ORDER BY c.id FOR UPDATE OF c,p`,
      [id, items.map((i) => i.id)],
    );
    if (
      records.length !== items.length ||
      records.some((c) => c.state !== 'pending')
    )
      fail('候选已处理或不可访问');
    for (const r of records)
      checkVersion(r.version, items.find((i) => i.id === r.id)!.version);
    return records;
  }
  async decide(u: User, id: string, input: unknown) {
    const q = read(
      z.discriminatedUnion('action', [
        z.strictObject({
          action: z.literal('ignore'),
          items: z.array(selected).min(1).max(100),
        }),
        z.strictObject({
          action: z.literal('replace'),
          items: z.array(selected).length(1),
          values: z.array(suggestion).min(1).max(30),
        }),
        z.strictObject({
          action: z.literal('draft'),
          items: z.array(selected).min(1).max(100),
          content: article,
        }),
      ]),
      input,
    );
    return this.db.transaction(async (m) => {
      const rows = await this.lock(m, id, q.items);
      if (q.action === 'replace') {
        const [original] = rows;
        if (q.values.length === 1) {
          const [item] = q.values;
          await m.query(
            `UPDATE website_kb_candidates SET kind=$2,content=$3,version=version+1,
               reviewer=$4,updated_at=now() WHERE id=$1`,
            [
              original.id,
              item.kind,
              { ...item, evidence: original.content.evidence },
              u.id,
            ],
          );
        } else {
          await m.query(
            `UPDATE website_kb_candidates SET state='split',version=version+1,
               reviewer=$2,updated_at=now() WHERE id=$1`,
            [original.id, u.id],
          );
          await m.query(
            `INSERT INTO website_kb_candidates(part_id,kind,content,config_version) SELECT $1,item->>'kind',item,$2 FROM jsonb_array_elements($3::jsonb) item`,
            [
              original.part_id,
              original.config_version,
              JSON.stringify(
                q.values.map((item) => ({
                  ...item,
                  evidence: original.content.evidence,
                })),
              ),
            ],
          );
        }
        return { id };
      }
      let resultId: string | undefined;
      if (q.action === 'draft') {
        requireAction(u, 'website:knowledge:edit');
        if (rows.some((c) => c.kind !== 'knowledge' && c.kind !== 'question'))
          fail('独立站资源和留档内容请先改为知识库或待核实问题，再转草稿', 400);
        resultId = (
          await this.knowledge.create(
            u,
            { ...q.content, parts: [...new Set(rows.map((r) => r.part_id))] },
            m,
          )
        ).id;
      }
      await m.query(
        'UPDATE website_kb_candidates SET state=$2,version=version+1,reviewer=$3,result_id=$4,updated_at=now() WHERE id=ANY($1::uuid[])',
        [
          rows.map((r) => r.id),
          q.action === 'draft' ? 'drafted' : 'ignored',
          u.id,
          resultId,
        ],
      );
      return { id, resultId };
    });
  }
  async resources(u: User, id: string, input: unknown) {
    const q = read(
      z.strictObject({
        configVersion: z.int().nonnegative(),
        items: z.array(selected.extend({ change })).min(1).max(100),
      }),
      input,
    );
    return this.db.transaction(async (m) => {
      const rows = await this.lock(m, id, q.items);
      if (rows.some((r) => r.kind !== 'resource'))
        fail('只能勾选资源候选', 400);
      const merged = new Map<string, z.infer<typeof change>>();
      for (const item of q.items) {
        const { record, profile, action } = item.change;
        const key = read(uuid, record.id);
        if (merged.has(key) && !isDeepStrictEqual(item.change, merged.get(key)))
          fail('请先合并同一资源的所有候选，提交一致的最终值', 400);
        merged.set(key, item.change);
        const e = (profile?.evidence ?? record.evidence) as
          { pending?: boolean; checkedOn?: string } | undefined;
        if (
          action === 'create' &&
          record.status === 'enabled' &&
          (e?.pending || !e?.checkedOn)
        )
          fail('未核实的新资源请先停用', 400);
      }
      const saved = await this.site.assistantResources(
        m,
        q.configVersion,
        [...merged.values()],
        u,
      );
      await m.query(
        `WITH saved AS (
          UPDATE website_kb_candidates c SET state='saved',version=c.version+1,reviewer=$2,result_id=i.target,updated_at=now()
          FROM jsonb_to_recordset($1::jsonb) AS i(id uuid,target uuid) WHERE c.id=i.id RETURNING c.id)
        INSERT INTO operation_logs(category,action,success,result,actor_id,actor_name,scope,detail)
        SELECT 'ai','导入独立站资源',true,'success',$2,$3,$4,jsonb_build_object('recordId',id) FROM saved`,
        [
          JSON.stringify(
            q.items.map((item) => ({
              id: item.id,
              target: item.change.record.id,
            })),
          ),
          u.id,
          u.nickname,
          u.scope,
        ],
      );
      return { id, version: saved.version };
    });
  }
}
