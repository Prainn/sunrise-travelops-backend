import { BusinessException } from '../common/exceptions/business.exception';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  randomUUID,
  randomBytes,
  createHmac,
  timingSafeEqual,
} from 'node:crypto';
import { toDataURL } from 'qrcode';
import { DataSource, EntityManager } from 'typeorm';
import type { AuthenticatedUser } from '../auth/auth.types';
import { WebsiteService } from '../website/website.service';
import { MediaConfig } from '../media/media.config';
import { MediaService } from '../media/media.service';
import { cardExportImage } from './card-export-image';
import { CardAI, CardAiError } from './card-ai';
import { cardCoordinators, fromManual, shiftManualDates } from './manual-card';
import { CardReminders, schedule } from './card-reminders';
import {
  ManualCard,
  UpdateManualCard,
  SelectCard,
  SaveCard,
  CardList,
  ChangeCityImages,
  ChangeVisitImages,
  GenerateCard,
  VerifyGuest,
  ReadGuest,
  ReadGuestImage,
} from './card.dto';
import {
  Draft,
  Publication,
  fromPlan,
  issues,
  invalid,
  photoUrls,
  refreshCardPhotos,
  visitIds,
  normalized,
  personal,
  replaceContent,
} from './card-content';

const shanghai = "(now() AT TIME ZONE 'Asia/Shanghai')::date";
const running = "c.job_id IS NOT NULL AND c.job_at>now()-interval '15 minutes'";
const available = `c.published_end+8>${shanghai} AND c.revoked_at IS NULL AND c.replaced_at IS NULL AND o.active`;
const status = `CASE WHEN c.revoked_at IS NOT NULL OR NOT o.active THEN 'revoked'
WHEN c.published_end+8<=${shanghai} AND c.version=c.published_version THEN 'expired'
WHEN c.version=c.published_version THEN 'published' WHEN c.started THEN 'draft' ELSE 'waiting' END`;
const base = `FROM trip_cards c JOIN trip_card_sources o ON o.card_id=c.id JOIN users u ON u.id=c.confirmed_by LEFT JOIN users a ON a.id=o.owner_id LEFT JOIN users b ON b.id=o.operator_id
WHERE c.replaced_at IS NULL AND ($1::uuid IS NULL OR $1 IN (o.owner_id,o.operator_id))`;
const columns = `c.id,c.inquiry_id AS "inquiryId",o.inquiry_code AS "inquiryCode",o.code AS "cardCode",o.customer_name AS "customerName",c.itinerary_id AS "itineraryId",o.title AS "itineraryTitle",o.duration,o.pax,
c.start_date::text AS "startDate",c.end_date::text AS "endDate",c.confirmed_at AS "confirmedAt",u.nickname AS "confirmedBy",o.owner_id AS "ownerId",a.nickname AS owner,o.operator_id AS "operatorId",b.nickname AS operator,
c.version,c.published_version AS "publishedVersion",c.published_at AS "publishedAt",coalesce((${available}),false) AS "live",${status} AS status,
(${running}) AS publishing,CASE WHEN c.job_id IS NOT NULL AND NOT (${running}) THEN '发布超时，请重试' ELSE c.failure END AS failure,
ARRAY(SELECT city->>'name' FROM jsonb_array_elements(c.draft->'content'->'cities') city) AS route`;
interface Row {
  itineraryId: string | null;
  inquiryId: string | null;
  cardCode: string;
  customerName: string;
  pax: number | null;
  ownerId: string;
  owner: string | null;
  operatorId: string | null;
  operator: string | null;
  id: string;
  version: number;
  draft: Draft;
  status: string;
  startDate: string | null;
  publishing: boolean;
  live: boolean;
  access_key: string | null;
}
function scope(u: AuthenticatedUser, menu = 'website-trip-cards') {
  if (
    !['headquarters', 'website'].includes(u.scope) ||
    !u.menuKeys.includes(menu)
  )
    throw new BusinessException({
      status: 403,
      code: 'AUTH_FORBIDDEN',
      message: '无权访问行程卡片',
    });
  return u.scope === 'headquarters' || u.roles.includes('BUSINESS_MANAGER')
    ? null
    : u.id;
}
function check(row: Row, version: number) {
  if (row.version !== version || row.status === 'revoked')
    throw new BusinessException({
      status: 409,
      code: 'CONFLICT',
      message: '卡片已更新或已撤销，请刷新',
    });
}
function manualAccess(row: Row, u: AuthenticatedUser) {
  if (row.inquiryId !== null) invalid('询盘卡片不能修改手动建卡资料');
  if (row.publishing || row.status === 'expired' || row.status === 'revoked')
    throw new BusinessException({
      status: 409,
      code: 'CONFLICT',
      message: '卡片正在发布、已到期或已撤销，请刷新列表',
    });
  const unrestricted = scope(u) === null;
  return {
    canChangeOwner: unrestricted,
    canChangeOperator: unrestricted || u.id === row.ownerId,
  };
}
@Injectable()
export class TripCardsService {
  private logger = new Logger(TripCardsService.name);
  constructor(
    private db: DataSource,
    private website: WebsiteService,
    private media: MediaConfig,
    private storage: MediaService,
    private reminders: CardReminders,
    private ai: CardAI,
    private config: ConfigService,
  ) {}
  async upload(f: Express.Multer.File, u: AuthenticatedUser) {
    scope(u, 'website-config');
    const p = await this.storage.upload(f.buffer, f.originalname, u);
    await this.db.query(
      'INSERT INTO trip_card_images(asset_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [p.id],
    );
    return { imageId: p.id, url: p.originalUrl };
  }
  async photos(ids: string[], u: AuthenticatedUser) {
    scope(u, 'website-config');
    return photoUrls(this.db.manager, this.media, ids);
  }
  async manualOptions(u: AuthenticatedUser) {
    const ownerId = scope(u);
    const m = this.db.manager;
    const config = await this.website.config(m, 'website');
    return {
      ownerId,
      coordinators: await cardCoordinators(m),
      cities: config.cities
        .filter((c) => c.status === 'enabled')
        .map((c) => ({ id: c.id, name: c.nameZh })),
    };
  }
  async manualResources(cityId: string, u: AuthenticatedUser) {
    scope(u);
    const config = await this.website.config(this.db.manager, 'website');
    if (!config.cities.some((c) => c.id === cityId && c.status === 'enabled'))
      invalid('城市已停用或不存在');
    const inCity = (item: { cityId: string; status: string }) =>
      item.cityId === cityId && item.status === 'enabled';
    const option = (item: { id: string; nameZh: string }) => ({
      id: item.id,
      name: item.nameZh,
    });
    return {
      attractions: config.attractions.filter(inCity).map(option),
      hotels: config.hotels.filter(inCity).map(option),
    };
  }
  async createManual(input: ManualCard, u: AuthenticatedUser) {
    const owner = scope(u);
    if (owner && input.ownerId !== owner)
      throw new BusinessException({
        status: 403,
        code: 'AUTH_FORBIDDEN',
        message: '只能为自己收客的行程建卡',
      });
    const card = await this.db.transaction(async (m) => {
      const coordinators = await cardCoordinators(m);
      for (const id of [input.ownerId, input.operatorId]) {
        if (id && !coordinators.some((c) => c.id === id))
          invalid('请选用有效的独立站计调');
      }
      const draft = await fromManual(
        m,
        this.media,
        input,
        await this.website.config(m, 'website'),
      );
      const [created] = await m.query<{ id: string }[]>(
        `INSERT INTO trip_cards(confirmed_by,manual_request,manual_code,manual_customer,manual_pax,manual_owner,manual_operator,draft,start_date,end_date,started)
         VALUES($1,$2,'TC-'||nextval('manual_card_number'),$3,$4,$5,$6,$7,$8,$9,true)
         ON CONFLICT (confirmed_by,manual_request) DO NOTHING RETURNING id`,
        [
          u.id,
          input.requestId,
          input.customerName.trim(),
          input.pax,
          input.ownerId,
          input.operatorId,
          JSON.stringify(draft),
          input.startDate,
          draft.content.days.at(-1)?.date,
        ],
      );
      if (!created) {
        const [existing] = await m.query<{ id: string }[]>(
          'SELECT id FROM trip_cards WHERE confirmed_by=$1 AND manual_request=$2 AND ($3::uuid IS NULL OR manual_owner=$3)',
          [u.id, input.requestId, owner],
        );
        if (!existing) invalid('请重新打开新建卡片窗口');
        return existing;
      }
      await schedule(m, created.id, input.startDate, true);
      return created;
    });
    this.reminders.wake();
    return card;
  }
  async select(id: string, input: SelectCard, u: AuthenticatedUser) {
    scope(u, 'inquiries');
    if (u.allowedRoutes && !u.allowedRoutes.includes('WebsiteInquiryList'))
      throw new BusinessException({
        status: 403,
        code: 'AUTH_FORBIDDEN',
        message: '无权访问独立站询盘',
      });
    const result = await this.db.transaction(async (m) => {
      const { inquiry, itinerary } = await this.website.itinerary(
        input.itineraryId,
        u,
        m,
        true,
      );
      if (
        inquiry.id !== id ||
        inquiry.businessUnit !== 'website' ||
        itinerary.businessUnit !== 'website' ||
        itinerary.status !== 'quoted' ||
        ['lost', 'archived'].includes(inquiry.status)
      )
        invalid('请选择当前有效询盘下已报价锁定的行程');
      const [existing] = await m.query<{ id: string; itinerary_id: string }[]>(
        'SELECT id,itinerary_id FROM trip_cards WHERE inquiry_id=$1 AND replaced_at IS NULL FOR UPDATE',
        [id],
      );
      if (existing?.itinerary_id === itinerary.id) return { id: existing.id };
      if ((existing?.id ?? null) !== input.previousCardId)
        throw new BusinessException({
          status: 409,
          code: 'CONFLICT',
          message: '采用的方案已变化，请核对后再确认',
        });
      const draft = await fromPlan(
        m,
        this.media,
        itinerary,
        await this.website.config(m, 'website', itinerary.configVersion),
        await this.website.config(m, 'website'),
      );
      if (existing) await this.disable(m, existing.id, true);
      const [card] = await m.query<{ id: string }[]>(
        `INSERT INTO trip_cards(inquiry_id,itinerary_id,confirmed_by,draft,start_date,end_date) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
        [
          id,
          itinerary.id,
          u.id,
          JSON.stringify(draft),
          draft.content.days[0].date,
          draft.content.days.at(-1)?.date,
        ],
      );
      await schedule(m, card.id, draft.content.days[0].date, true);
      return card;
    });
    this.reminders.wake();
    return result;
  }
  private async disable(m: EntityManager, id: string, replace: boolean) {
    await m.query(
      `UPDATE trip_cards SET ${replace ? 'replaced_at' : 'revoked_at'}=now(),version=version+1,job_id=NULL,failure=NULL WHERE id=$1`,
      [id],
    );
    await m.query(
      'UPDATE trip_card_reminders SET cancelled=true WHERE card_id=$1',
      [id],
    );
    await m.query(
      "UPDATE trip_card_deliveries SET status='cancelled' WHERE reminder_id IN (SELECT id FROM trip_card_reminders WHERE card_id=$1) AND status='pending' AND digest_id IS NULL",
      [id],
    );
  }
  async list(q: CardList, u: AuthenticatedUser) {
    const where =
      base +
      ` AND ($2::text IS NULL OR ${status}=$2) AND ($3::date IS NULL OR c.start_date>=$3) AND ($4::date IS NULL OR c.start_date<=$4)
AND ($5::uuid IS NULL OR o.owner_id=$5) AND ($6::uuid IS NULL OR o.operator_id=$6)
AND strpos(lower(concat_ws(' ',o.code,o.customer_name,o.title,c.draft->'content'->'cities')),lower($7))>0`;
    const params = [
      scope(u),
      q.status,
      q.from,
      q.to,
      q.ownerId,
      q.operatorId,
      q.keyword?.trim() ?? '',
    ];
    const [count] = await this.db.query<{ total: number }[]>(
      `SELECT count(*)::int AS total ${where}`,
      params,
    );
    const list = await this.db.query<unknown[]>(
      `SELECT ${columns} ${where} ORDER BY c.start_date NULLS LAST,c.confirmed_at DESC,c.id LIMIT $8 OFFSET $9`,
      [...params, q.pageSize, (q.page - 1) * q.pageSize],
    );
    return { list, total: count.total, page: q.page, pageSize: q.pageSize };
  }
  private async row(
    id: string,
    u: AuthenticatedUser,
    m = this.db.manager,
    lock = false,
  ) {
    const [r] = await m.query<Row[]>(
      `SELECT ${columns},c.draft,c.access_key ${base} AND c.id=$2 ${lock ? 'FOR UPDATE OF c' : ''}`,
      [scope(u), id],
    );
    if (!r)
      throw new BusinessException({
        status: 404,
        code: 'NOT_FOUND',
        message: '卡片不存在',
      });
    return r;
  }
  async detail(id: string, u: AuthenticatedUser) {
    const { draft, access_key, ...meta } = await this.row(id, u);
    const link = meta.live && access_key ? this.link(access_key) : null;
    return {
      ...meta,
      draft: draft.content,
      images: draft.images,
      customCityIds: Object.keys(draft.cityUploads ?? {}),
      customVisitIds: Object.keys(draft.visitUploads ?? {}),
      issues: issues(draft.content),
      link,
      qr: link ? await toDataURL(link, { width: 512 }) : null,
    };
  }
  private link(key: string) {
    return new URL(
      '/my-trip#' + key,
      this.config.getOrThrow<string>('FEISHU_WEB_BASE_URL'),
    ).href;
  }
  async manualRecord(id: string, u: AuthenticatedUser) {
    const row = await this.row(id, u);
    const access = manualAccess(row, u);
    const coordinators = access.canChangeOperator
      ? await cardCoordinators(this.db.manager)
      : [];
    return {
      ...access,
      coordinators,
      cardCode: row.cardCode,
      version: row.version,
      customerName: row.customerName,
      title: row.draft.content.title,
      startDate: row.startDate,
      duration: row.draft.content.days.length,
      pax: row.pax,
      ownerId: row.ownerId,
      owner: row.owner,
      operatorId: row.operatorId,
      operator: row.operator,
    };
  }
  async updateManual(
    id: string,
    input: UpdateManualCard,
    u: AuthenticatedUser,
  ) {
    return this.db.transaction(async (m) => {
      const row = await this.row(id, u, m, true);
      check(row, input.version);
      const access = manualAccess(row, u);
      const ownerChanged = input.ownerId !== row.ownerId;
      const operatorChanged = (input.operatorId ?? null) !== row.operatorId;
      if (
        (ownerChanged && !access.canChangeOwner) ||
        (operatorChanged && !access.canChangeOperator)
      )
        throw new BusinessException({
          status: 403,
          code: 'AUTH_FORBIDDEN',
          message: '无权调整该卡片的计调归属',
        });
      if (ownerChanged || operatorChanged) {
        const active = await cardCoordinators(m);
        for (const target of [
          ownerChanged && input.ownerId,
          operatorChanged && input.operatorId,
        ]) {
          if (target && !active.some((c) => c.id === target))
            invalid('请选用有效的独立站计调');
        }
      }
      const content = row.draft.content;
      const dateChanged = input.startDate !== row.startDate;
      const changed = dateChanged || content.title !== input.title.trim();
      content.title = input.title.trim();
      shiftManualDates(content.days, input.startDate);
      // Internal edits advance the lock without making unchanged guest content a draft.
      await m.query(
        `UPDATE trip_cards SET manual_customer=$2,manual_pax=$3,manual_owner=$4,manual_operator=$5,
          draft=$6,start_date=$7,end_date=$8,edited_by=$9,version=version+1,
          published_version=CASE WHEN NOT $10 AND version=published_version THEN version+1 ELSE published_version END,
          job_id=NULL,failure=CASE WHEN $10 THEN NULL ELSE failure END WHERE id=$1`,
        [
          id,
          input.customerName.trim(),
          input.pax,
          input.ownerId,
          input.operatorId ?? null,
          JSON.stringify(row.draft),
          input.startDate,
          content.days.at(-1)?.date,
          u.id,
          changed,
        ],
      );
      if (dateChanged) await schedule(m, id, input.startDate);
      return { id, version: row.version + 1 };
    });
  }
  async changeImages(
    id: string,
    kind: 'city' | 'visit',
    targetId: string | undefined,
    input: ChangeCityImages | ChangeVisitImages,
    file: Express.Multer.File | undefined,
    u: AuthenticatedUser,
  ) {
    const { action, version } = input;
    const key = kind === 'city' ? 'cityUploads' : 'visitUploads';
    const label = kind === 'city' ? '城市' : '景点';
    const validate = (row: Row) => {
      check(row, version);
      if (row.publishing || row.status === 'expired')
        throw new BusinessException({
          status: 409,
          code: 'CONFLICT',
          message: '卡片正在发布或已到期',
        });
      if (action === 'sync') {
        if (targetId !== undefined) invalid('批量更新无需指定' + label);
        return;
      }
      const content = row.draft.content;
      if (!targetId) invalid('请选择' + label);
      const exists =
        kind === 'city'
          ? content.cities.some((c) => c.id === targetId)
          : visitIds(content).has(targetId);
      if (!exists) invalid('请核对卡片' + label);
      if (action === 'reset' && !row.draft[key]?.[targetId])
        invalid('该' + label + '没有单独上传的图片');
    };
    if ((action === 'upload') !== Boolean(file)) invalid('请核对上传文件');
    // Check access before writing to OSS, then recheck under lock after upload.
    if (file) {
      validate(await this.row(id, u));
      if (!this.media.publicOrigin) invalid('请先配置图片访问地址');
    }
    const upload = file
      ? await this.storage.upload(file.buffer, file.originalname, u)
      : null;
    return this.db.transaction(async (m) => {
      const row = await this.row(id, u, m, true);
      validate(row);
      const { draft } = row;
      let updatedCount = 1;
      if (upload && targetId) {
        const [asset] = await m.query<unknown[]>(
          "SELECT id FROM oss_resources WHERE id=$1 AND state='ready' AND environment=$2 FOR SHARE",
          [upload.id, this.media.environment],
        );
        if (!asset || !upload.originalUrl) invalid('图片不可用，请重新上传');
        (draft[key] ??= {})[targetId] = upload.id;
        draft.images[targetId] = upload.originalUrl;
      } else {
        updatedCount = await refreshCardPhotos(
          m,
          this.media,
          draft,
          await this.website.config(m, 'website'),
          kind,
          row.itineraryId,
          targetId,
        );
      }
      if (updatedCount)
        await m.query(
          'UPDATE trip_cards SET draft=$2,edited_by=$3,version=version+1,started=true,job_id=NULL,failure=NULL WHERE id=$1',
          [id, JSON.stringify(draft), u.id],
        );
      return {
        version: updatedCount ? version + 1 : version,
        images: draft.images,
        customCityIds: Object.keys(draft.cityUploads ?? {}),
        customVisitIds: Object.keys(draft.visitUploads ?? {}),
        updatedCount,
      };
    });
  }
  async save(id: string, input: SaveCard, u: AuthenticatedUser) {
    await this.db.transaction(async (m) => {
      const row = await this.row(id, u, m, true);
      check(row, input.version);
      const c = input.draft;
      replaceContent(row.draft, c);
      await m.query(
        `UPDATE trip_cards SET draft=$2,edited_by=$3,version=version+1,started=true,start_date=$4,end_date=$5,job_id=NULL,failure=NULL WHERE id=$1`,
        [
          id,
          JSON.stringify(row.draft),
          u.id,
          c.days[0].date,
          c.days.at(-1)?.date,
        ],
      );
      if (c.days[0].date !== row.startDate)
        await schedule(m, id, c.days[0].date);
    });
    return this.detail(id, u);
  }
  async generate(id: string, input: GenerateCard, u: AuthenticatedUser) {
    const row = await this.row(id, u);
    check(row, input.version);
    return this.ai.generate(row.draft.content, input);
  }
  async revoke(id: string, version: number, u: AuthenticatedUser) {
    return this.db.transaction(async (m) => {
      const row = await this.row(id, u, m, true);
      check(row, version);
      if (!row.live)
        throw new BusinessException({
          status: 409,
          code: 'CONFLICT',
          message: '目前没有可撤销的访问链接',
        });
      await this.disable(m, id, false);
      return { id, status: 'revoked' };
    });
  }
  async publish(id: string, version: number, u: AuthenticatedUser) {
    const job = randomUUID();
    const draft = await this.db.transaction(async (m) => {
      const row = await this.row(id, u, m, true);
      check(row, version);
      if (row.publishing || row.status === 'published') return null;
      const problems = issues(row.draft.content);
      if (problems.length) invalid('请补全卡片后再发布', { issues: problems });
      const [valid] = await m.query<unknown[]>(
        `SELECT 1 FROM trip_cards WHERE id=$1 AND end_date+8>${shanghai}`,
        [id],
      );
      if (!valid) invalid('行程已到期');
      this.link('check');
      await m.query(
        'UPDATE trip_cards SET job_id=$2,job_at=now(),failure=NULL WHERE id=$1',
        [id, job],
      );
      return row.draft;
    });
    if (draft)
      void this.finish(id, job, version, draft, u.id).catch(() =>
        this.logger.error('写入发布结果失败'),
      );
    return { id, version };
  }
  private async finish(
    id: string,
    job: string,
    version: number,
    draft: Draft,
    actor: string,
  ) {
    const guard = `c.id=$1 AND c.job_id=$2 AND c.version=$3 AND c.replaced_at IS NULL AND c.revoked_at IS NULL AND ${running} AND c.end_date+8>${shanghai}
AND EXISTS(SELECT FROM trip_card_sources o WHERE o.card_id=c.id AND o.active)`;
    try {
      const english = await this.ai.translate(
        draft.content,
        async () =>
          !!(
            await this.db.query<unknown[]>(
              `SELECT 1 FROM trip_cards c WHERE ${guard}`,
              [id, job, version],
            )
          ).length,
      );
      await this.db.query(
        `UPDATE trip_cards c SET publication=$4,access_key=coalesce(access_key,$5),published_version=version,published_end=end_date,published_by=$6,published_at=now(),job_id=NULL,failure=NULL WHERE ${guard}`,
        [
          id,
          job,
          version,
          JSON.stringify({ ...draft, english }),
          randomBytes(32).toString('base64url'),
          actor,
        ],
      );
    } catch (e) {
      await this.db.query(
        'UPDATE trip_cards SET job_id=NULL,failure=$4 WHERE id=$1 AND job_id=$2 AND version=$3',
        [
          id,
          job,
          version,
          e instanceof CardAiError ? e.message : '发布失败，请重试',
        ],
      );
    }
  }
  async previewImage(id: string, imageKey: string, u: AuthenticatedUser) {
    const { draft } = await this.row(id, u);
    return cardExportImage(this.media, draft.images, imageKey);
  }
  async guestImage(input: ReadGuestImage) {
    const { images } = await this.guest({
      token: input.token,
      session: input.session,
    });
    return cardExportImage(this.media, images, input.imageKey);
  }
  async guest(input: VerifyGuest | ReadGuest) {
    const [r] = await this.db.query<
      { publication: Publication; published_at: Date }[]
    >(
      `SELECT c.publication,c.published_at FROM trip_cards c JOIN trip_card_sources o ON o.card_id=c.id WHERE c.access_key=$1 AND ${available}`,
      [input.token],
    );
    if (!r)
      throw new BusinessException({
        status: 404,
        code: 'NOT_FOUND',
        message: 'This trip is unavailable',
      });
    const { content, english, images } = r.publication;
    const key = this.config.getOrThrow<string>('JWT_SECRET');
    for (const g of content.guests) {
      const session = createHmac('sha256', key)
        .update(
          JSON.stringify(['my-trip', input.token, g.id, normalized(g.name)]),
        )
        .digest('base64url');
      const expected = 'name' in input ? normalized(g.name) : session;
      const actual = 'name' in input ? normalized(input.name) : input.session;
      if (
        Buffer.byteLength(actual) === Buffer.byteLength(expected) &&
        timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
      )
        return {
          session,
          guestName: g.name.trim().replace(/\s+/gu, ' '),
          updatedAt: r.published_at,
          images,
          zh: personal(content, g.id),
          en: personal(english, g.id),
        };
    }
    throw new BusinessException({
      status: 403,
      code: 'AUTH_FORBIDDEN',
      message: 'Please verify your name',
    });
  }
}
