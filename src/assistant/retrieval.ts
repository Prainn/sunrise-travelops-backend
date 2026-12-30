import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { z } from 'zod';
import { WebsiteService } from '../website/website.service';
import { inPeriod, runs, openingWindows } from '../website/catalog-calendar';
import { today, type Evidence } from '../website/catalog.schema';
import type { Call } from '../ai-review/call-meter';
import { Models, indexText, liveEntries } from './models.service';
import type { Article } from './knowledge.service';
import type { User } from './shared';
export type Citation = {
  id: string;
  version: number;
  kind: string;
  title: string;
  checkedOn?: string;
  validFrom?: string;
  validTo?: string;
  verified: boolean;
};
type Hit = Citation & { data: unknown };
const phrase = z.string().max(120);
export const lookup = z
  .object({
    terms: z.array(phrase).max(16).default([]),
    dates: z.array(z.iso.date()).max(10).default([]),
    from: phrase.default(''),
    to: phrase.default(''),
    mode: phrase.default(''),
    scope: z.enum([
      'identity',
      'chat',
      'resources',
      'knowledge',
      'both',
      'recommend',
      'entry',
    ]),
  })
  .transform((q) => ({
    ...q,
    resources: ['resources', 'both', 'recommend', 'entry'].includes(q.scope),
    knowledge: ['resources', 'knowledge', 'both', 'recommend'].includes(
      q.scope,
    ),
  }));
type Query = z.infer<typeof lookup>;
type Snapshot = Awaited<ReturnType<WebsiteService['snapshot']>>;
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export function facts({ config, catalog }: Snapshot, q: Query) {
  const results: Hit[] = [],
    dates = q.dates.length ? q.dates : [today()];
  let excluded = 0;
  const names = new Map<string, string[]>(),
    allowed = new Set<string>();
  for (const r of [
    ...config.cities,
    ...config.attractions,
    ...config.hotels,
    ...catalog.places,
  ])
    if (r.status === 'enabled') {
      const aliases =
        'aliases' in r
          ? r.aliases
          : [...catalog.attractions, ...catalog.cities, ...catalog.hotels].find(
              (x) => x.id === r.id,
            )?.aliases;
      names.set(r.id, [r.nameZh, r.nameEn, ...(aliases ?? [])]);
      allowed.add(r.id);
    }
  const matches = (id: string, s: string) =>
    !!s && names.get(id)?.some((n) => eq(n, s));
  const cities = config.cities.filter((r) =>
    q.terms.some((t) => matches(r.id, t)),
  );
  // Interleave cities so the first destination cannot exhaust the evidence budget.
  const suggestions: Hit[] = [];
  if (q.scope === 'recommend') {
    const groups = cities.map((city) => {
      const options: Hit[] = [];
      for (const a of config.attractions) {
        if (
          a.cityId !== city.id ||
          !allowed.has(a.id) ||
          a.kind !== 'attraction'
        )
          continue;
        const profile = catalog.attractions.find((x) => x.id === a.id);
        const e = profile?.evidence;
        if (
          !inPeriod(e, today()) ||
          !dates.some(
            (day) =>
              inPeriod(e, day) &&
              (!q.dates.length ||
                !a.recommendedMonths.length ||
                a.recommendedMonths.includes(Number(day.slice(5, 7)))),
          )
        ) {
          excluded++;
          continue;
        }
        options.push({
          id: a.id,
          kind: 'attraction',
          title: a.nameZh,
          version: config.version,
          checkedOn: e?.checkedOn,
          validFrom: e?.validFrom,
          validTo: e?.validTo,
          verified: !!e?.checkedOn && !e.pending,
          data: {
            city: city.nameZh,
            // Free-text introductions may contain stale fares or fee inclusions.
            description: a.descriptionZh
              .split(/(?<=[。！？；\n])/u)
              .filter(
                (sentence) =>
                  !/票价|门票|费用|已含|包含|不含|免费|收费|元[起每/／人]|[¥￥]|\d+元|开放时间|营业时间/.test(
                    sentence,
                  ),
              )
              .join('')
              .slice(0, 160),
            recommendedMonths: a.recommendedMonths,
            audience: profile?.audience,
            accessibility: profile?.accessibility,
            seasonLimits: profile?.seasonLimits,
          },
        });
      }
      return options;
    });
    for (let i = 0; i < 12 && suggestions.length < 12; i++) {
      for (const group of groups) if (group[i]) suggestions.push(group[i]);
    }
  }
  for (const day of dates) {
    const add = (
      kind: string,
      id: string,
      title: string,
      data: unknown,
      e?: Evidence,
    ) => {
      if (!inPeriod(e, day)) {
        excluded++;
        return;
      }
      results.push({
        id,
        version: config.version,
        kind,
        title,
        checkedOn: e?.checkedOn,
        validFrom: e?.validFrom,
        validTo: e?.validTo,
        verified: !!e?.checkedOn && !e.pending,
        data: { day, value: data },
      });
    };
    const endpoint = (p: { id?: string; cityId: string }) => p.id ?? p.cityId;
    for (const j of catalog.journeys) {
      const a = endpoint(j.from),
        b = endpoint(j.to);
      if (!matches(a, q.from) || !matches(b, q.to)) continue;
      if (
        j.status !== 'enabled' ||
        (q.mode && q.mode !== j.mode) ||
        !allowed.has(j.from.cityId) ||
        !allowed.has(j.to.cityId)
      ) {
        excluded++;
        continue;
      }
      add(
        'journey',
        j.id,
        j.nameZh,
        {
          from: q.from,
          to: q.to,
          mode: j.mode,
          estimates: j.estimates?.filter((x) => inPeriod(x.evidence, day)),
          restrictions: j.restrictions,
          distanceKm: j.distanceKm,
        },
        j.evidence,
      );
    }
    for (const r of config.routes) {
      if (
        r.status !== 'enabled' ||
        !matches(r.fromCityId, q.from) ||
        !matches(r.toCityId, q.to) ||
        (q.mode && q.mode !== r.mode)
      )
        continue;
      add(
        'route',
        r.id,
        r.nameZh,
        {
          from: q.from,
          to: q.to,
          mode: r.mode,
          durationMinutes: r.durationMinutes,
          vehicleOptions: r.vehicleOptions,
        },
        catalog.routes.find((p) => p.id === r.id)?.evidence,
      );
    }
    for (const t of catalog.trains) {
      const from = catalog.places.find((p) => p.id === t.fromStationId),
        to = catalog.places.find((p) => p.id === t.toStationId);
      if (
        !from ||
        !to ||
        !allowed.has(from.id) ||
        !allowed.has(to.id) ||
        (q.mode && !['hsr', 'rail'].includes(q.mode))
      )
        continue;
      const direction =
        (!q.from || matches(from.id, q.from) || matches(from.cityId, q.from)) &&
        (!q.to || matches(to.id, q.to) || matches(to.cityId, q.to));
      if (
        !direction ||
        (!(q.from && q.to) && !q.terms.some((x) => eq(x, t.number)))
      )
        continue;
      if (
        !q.dates.length ||
        t.status !== 'enabled' ||
        t.service !== 'normal' ||
        !runs(t, day)
      ) {
        excluded++;
        continue;
      }
      add(
        'train',
        t.id,
        t.number,
        {
          from: from.nameZh,
          to: to.nameZh,
          departure: t.departure,
          arrival: t.arrival,
          fares: t.fares?.filter(
            (x) =>
              inPeriod(x.evidence, day) &&
              !!x.evidence?.checkedOn &&
              !x.evidence.pending,
          ),
        },
        t.evidence,
      );
    }
    for (const a of [
      ...config.attractions,
      ...config.hotels,
      ...catalog.places,
    ]) {
      if (
        !allowed.has(a.id) ||
        !allowed.has(a.cityId) ||
        (cities.length && !cities.some((c) => c.id === a.cityId))
      )
        continue;
      const p = catalog.attractions.find((x) => x.id === a.id),
        h = catalog.hotels.find((x) => x.id === a.id);
      if (
        !q.terms.some(
          (t) =>
            matches(a.id, t) ||
            [...(p?.aliases ?? []), ...(h?.aliases ?? [])].some((k) =>
              eq(k, t),
            ),
        )
      )
        continue;
      const city = names.get(a.cityId)?.[0];
      if (p) {
        const tickets = p.tickets
          ?.filter((t) => inPeriod(t.evidence, day))
          .map((t) => ({
            ...t,
            amount:
              t.evidence?.checkedOn &&
              !t.evidence.pending &&
              t.unit &&
              !p.evidence?.pending
                ? t.amount
                : undefined,
          }));
        add(
          'attraction',
          a.id,
          a.nameZh,
          {
            city,
            tickets,
            policies: p.policies?.filter((t) => inPeriod(t.evidence, day)),
            opening: openingWindows(
              p.openings?.filter((x) => !x.evidence?.pending) ?? [],
              day,
            ),
            accessible: p.accessible,
            accessibility: p.accessibility,
            audience: p.audience,
            seasonLimits: p.seasonLimits,
          },
          p.evidence,
        );
      } else
        add(
          'location',
          a.id,
          a.nameZh,
          {
            city,
            address: a.address,
            access: h?.directAccess,
            parking: h?.parking,
          },
          h?.evidence ?? ('evidence' in a ? a.evidence : undefined),
        );
    }
  }
  const exact = new Set(results.map((hit) => hit.id));
  results.push(...suggestions.filter((hit) => !exact.has(hit.id)));
  return { results, excluded };
}
export function similarity(a: number[], b: number[]) {
  if (a.length !== b.length) return 0;
  let sum = 0,
    x = 0,
    y = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i];
    x += a[i] ** 2;
    y += b[i] ** 2;
  }
  return sum / Math.sqrt(x * y) || 0;
}
@Injectable()
export class Retrieval {
  constructor(
    private db: DataSource,
    private models: Models,
    private site: WebsiteService,
  ) {}
  async search(
    u: User,
    q: Query,
    question: string,
    c: Call,
    check: () => Promise<void>,
  ) {
    const hits: Hit[] = [],
      status: Record<string, string> = {},
      s = await this.models.current();
    if (q.resources) {
      try {
        if (!u.permissions.includes('website:config:list'))
          status.resources = 'forbidden';
        else {
          const { results, excluded } = facts(
            await this.site.snapshot(this.db.manager, 'website'),
            q,
          );
          status.resources = results.length
            ? 'found'
            : excluded
              ? 'inapplicable'
              : 'empty';
          hits.push(...results.slice(0, q.scope === 'recommend' ? 12 : 8));
        }
      } catch {
        status.resources = 'failed';
      }
    }
    if (q.knowledge) {
      if (!u.permissions.includes('website:knowledge:list'))
        status.knowledge = 'forbidden';
      else {
        let v: number[] = [];
        if (s.vectors) {
          await check();
          try {
            v = await this.models.embed(s, question, {
              ...c,
              step: 'queryVector',
            });
            status.semantic = 'ok';
          } catch {
            status.semantic = 'failed';
          }
        } else status.semantic = 'disabled';
        try {
          const rows = await this.db.query<
            {
              id: string;
              version: number;
              content: Article;
              embedding: number[] | null;
            }[]
          >(
            `SELECT h.*,v.embedding FROM (${liveEntries}) h LEFT JOIN website_kb_vectors v ON v.entry_id=h.id AND v.version=h.version AND v.model=$1 AND v.dimensions=$2`,
            [s.model, s.dimensions],
          );
          let excluded = 0;
          const matches = rows
            .flatMap(({ content: a, id, version, embedding }) => {
              if (s.vectors && !embedding) status.semantic = 'incomplete';
              const score =
                v.length && embedding ? similarity(v, embedding) : 0;
              const lexical = q.terms.filter(
                (t) =>
                  t.length > 1 &&
                  indexText(a).toLowerCase().includes(t.toLowerCase()),
              ).length;
              const related = a.resources.some((r) =>
                hits.some((h) => h.id === r),
              );
              if (!lexical && !related && score < 0.52) return [];
              if (
                (a.validFrom && a.validFrom > today()) ||
                !(q.dates.length ? q.dates : [today()]).some(
                  (d) =>
                    inPeriod(a, d) &&
                    (!a.months.length ||
                      a.months.includes(Number(d.slice(5, 7)))),
                ) ||
                (a.resources.length && hits.length && !related)
              ) {
                excluded++;
                return [];
              }
              return [
                {
                  score: score + lexical + (related ? 3 : 0),
                  hit: {
                    kind: 'knowledge',
                    id,
                    version,
                    title: a.title,
                    verified: true,
                    checkedOn: a.checkedOn,
                    validFrom: a.validFrom,
                    validTo: a.validTo,
                    data: {
                      body: a.body,
                      conditions: a.conditions,
                      months: a.months,
                    },
                  },
                },
              ];
            })
            .sort((a, b) => b.score - a.score);
          status.knowledge = matches.length
            ? 'found'
            : excluded
              ? 'inapplicable'
              : 'empty';
          hits.push(...matches.slice(0, 5).map((r) => r.hit));
        } catch {
          status.knowledge = 'failed';
        }
      }
    }
    return { hits, status };
  }
  async valid(u: User, sources: Citation[]) {
    const current = await this.sourceCheck(u, sources);
    return sources.every(current);
  }
  async sourceCheck(
    u: User,
    sources: Citation[],
    db: DataSource | EntityManager = this.db,
  ) {
    const ids = new Set(
      sources.filter((s) => s.kind === 'knowledge').map((s) => s.id),
    );
    const revisions = new Map<string, number>();
    if (ids.size && u.permissions.includes('website:knowledge:list')) {
      const rows = await db.query<{ id: string; version: number }[]>(
        `SELECT id,version FROM (${liveEntries}) x WHERE id=ANY($1::uuid[]) AND coalesce((content->>'validFrom')::date,'-infinity')<=(now() at time zone 'Asia/Shanghai')::date`,
        [[...ids]],
      );
      for (const row of rows) revisions.set(row.id, row.version);
    }
    let configVersion: number | undefined;
    if (
      sources.some((s) => s.kind !== 'knowledge') &&
      u.permissions.includes('website:config:list')
    ) {
      const [v] = await db.query<{ version: number }[]>(
        "SELECT version FROM website_config_current WHERE business_unit='website'",
      );
      configVersion = v?.version;
    }
    const day = today();
    return (s: Citation) =>
      s.kind === 'knowledge'
        ? revisions.has(s.id) && revisions.get(s.id) === s.version
        : configVersion !== undefined &&
          s.version === configVersion &&
          inPeriod(s, day);
  }
}
