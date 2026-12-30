import { isDeepStrictEqual } from 'node:util';
import {
  emptyCatalog,
  parse,
  querySchema,
  reject,
  standalone,
  type Catalog,
} from './catalog.schema';
import { readCatalog } from './catalog-read';
import {
  editProfile,
  editStandalone,
  projectAttractionPrices,
  retainProfiles,
  type Snapshot,
} from './catalog-write';
import { validateCatalog } from './catalog-validation';
import { userDisplayNameSql } from '../users/user-display-name';
import {
  assertMailAssignable,
  recordMailAssignment,
} from '../mail/mail.assignment';
import { mailManager, requireMail } from '../mail/mail.types';
import { notifyWhatsappChange } from '../whatsapp/whatsapp-changes';
import { enqueueWhatsappAssignment } from '../whatsapp/whatsapp-notifications';
import { chatManager, chatPermission } from '../whatsapp/whatsapp.policy';
import {
  normalizeVehiclePrice,
  websiteAttractionPriceReference,
  websiteQuotationOptions,
  quotationPriceKey,
} from './website-price';
import type { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { createValidationException } from '../common/validation/validation-exception.factory';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import type { AuthenticatedUser } from '../auth/auth.types';
import { BusinessException } from '../common/exceptions/business.exception';
import type { ErrorCodeValue } from '../common/constants/error-code';
import { canDeleteInquiry } from '../common/inquiry-delete';
import { assertNoActiveTour } from '../common/tour-lock';
import { requireDictionaryItem } from '../common/dictionary-items';
import { nextBusinessCode } from '../common/business-code';
import { UserEntity, UserStatus } from '../users/user.entity';
import type {
  WebsiteBusinessUnit,
  WebsiteConfig,
  WebsiteConfigGroup,
  WebsiteConfigRecord,
  WebsiteInquiry,
  WebsiteInquiryInput,
  WebsiteDay,
  WebsiteItinerary,
  WebsiteItineraryResponse,
  WebsiteItineraryInput,
  WebsiteLogAction,
  WebsiteLogMetadata,
  WebsiteQuotation,
  WebsiteValidation,
} from './website.types';
import type {
  WebsiteConfigListQuery,
  WebsiteConfigRecordDto,
  WebsiteConfigVersionDto,
  WebsiteConfirmDto,
  WebsiteCreateItineraryDto,
  WebsiteInquiryQuery,
  WebsiteLogQuery,
  WebsiteResourceQuery,
  WebsiteTransferDto,
  WebsiteUpdateInquiryDto,
  WebsiteUpdateItineraryDto,
} from './website.dto';
import {
  WebsiteCityDto,
  WebsiteAttractionDto,
  WebsiteConfigHotelDto,
  WebsiteRouteDto,
  WebsitePatternDto,
  WebsiteSkeletonDto,
  WebsiteTemplateDto,
} from './website.dto';
import {
  websiteTransportVehicleLabel,
  buildWebsitePreview,
  generateWebsiteDraft,
  validateWebsiteConfig,
} from './website-engine';
import { quotedHotelDays } from './website-nightly-pricing';
import {
  loadWebsiteDetails,
  loadWebsiteDetailsBatch,
  saveWebsiteDetails,
} from './website.persistence';
import { sameServiceDates, websiteDayDate } from './website-service-dates';
import { WEBSITE_LOG_ACTIONS } from './website.types';
import { websiteLogChanges } from './website-log-changes';
import { captureLogNames, presentWebsiteLogs } from './website-log-history';
import type { StoredWebsiteLog } from './website-log-history';

type ResourceKind =
  'city' | 'attraction' | 'hotel' | 'restaurant' | 'transport';
interface ResourceReference {
  key: string;
  kind: ResourceKind;
  id: string;
}
export interface ResourceOption {
  address?: string;
  id: string;
  name: string;
  city?: string;
  seats?: number;
}
export interface ResourceDetail extends Omit<ResourceOption, 'city'> {
  city?: string | null;
  status: 'enabled' | 'disabled';
}
export interface OwnerOption {
  id: string;
  name: string;
  username: string;
}
type ItineraryRow = Omit<WebsiteItinerary, 'days' | 'vehiclePrices'>;
const resourceTables: Record<ResourceKind, string> = {
  city: 'resource_cities',
  attraction: 'resource_attractions',
  hotel: 'resource_hotels',
  restaurant: 'resource_restaurants',
  transport: 'resource_transports',
};
const configRecordTypes: Record<
  WebsiteConfigGroup,
  new () => WebsiteConfigRecord
> = {
  cities: WebsiteCityDto,
  attractions: WebsiteAttractionDto,
  hotels: WebsiteConfigHotelDto,
  routes: WebsiteRouteDto,
  patterns: WebsitePatternDto,
  skeletons: WebsiteSkeletonDto,
  templates: WebsiteTemplateDto,
};
const configGroupLimits: Record<WebsiteConfigGroup, number> = {
  cities: 1000,
  attractions: 5000,
  hotels: 5000,
  routes: 5000,
  patterns: 1000,
  skeletons: 1000,
  templates: 5000,
};
const inquiryColumns = `i.id,
  (SELECT c.id FROM trip_cards c WHERE c.inquiry_id=i.id AND c.replaced_at IS NULL) AS "tripCardId",
  (SELECT c.itinerary_id FROM trip_cards c WHERE c.inquiry_id=i.id AND c.replaced_at IS NULL) AS "confirmedItineraryId",
  EXISTS(SELECT FROM website_itineraries a WHERE a.inquiry_id=i.id AND a.business_unit='website' AND a.status='quoted') AS "hasLockedItinerary",
  i.code,i.business_unit AS "businessUnit",i.customer_name AS "customerName",i.planned_days AS "plannedDays",
  EXISTS(SELECT 1 FROM tours t WHERE t.source_module='website' AND t.inquiry_id=i.id AND t.status='active') AS "hasActiveTour",
  i.country_item_id AS "countryItemId",i.country_code AS "countryCode",i.country_or_region AS "countryOrRegion",
  i.requirements,i.owner_id AS "ownerId",${userDisplayNameSql('i.owner_id', 'i.owner')} AS owner,i.contact_info AS "contactInfo",
  to_char(i.received_at,'YYYY-MM-DD HH24:MI') AS "receivedAt",i.contact_channel AS "contactChannel",
  i.whatsapp_source_id AS "whatsappSourceId",i.website_inquiry_no AS "websiteInquiryNo",
  i.landing_page AS "landingPage",i.acquisition_source AS "acquisitionSource",
  i.start_date::text AS "startDate",i.service_dates::text[] AS "serviceDates",i.pax,i.destinations,
  i.internal_remark AS "internalRemark",i.lost_reason AS "lostReason",i.status,i.version,
  to_char(i.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  to_char(i.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"`;
const itineraryColumns = `id,(SELECT confirmed_at FROM website_quotations w WHERE w.itinerary_id=website_itineraries.id) AS "quotedAt",business_unit AS "businessUnit",inquiry_id AS "inquiryId",code,title,duration,start_date::text AS "startDate",pax,
  hotel_pricing_mode AS "hotelPricingMode",nightly_show_hotel_price AS "nightlyShowHotelPrice",
  service_dates::text[] AS "serviceDates",config_version AS "configVersion",reorder_draft AS "reorderDraft",status,version,
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"`;
function fail(
  code: ErrorCodeValue,
  message: string,
  status: HttpStatus,
  details?: Record<string, unknown>,
): never {
  throw new BusinessException({ code, message, status, details });
}
function invalid(message: string, details?: Record<string, unknown>): never {
  return fail('ITINERARY_INVALID', message, HttpStatus.BAD_REQUEST, details);
}
function referencedCityIds(days: WebsiteDay[]) {
  return new Set(
    days.flatMap((day) => [
      day.departCityId,
      day.endCityId,
      ...(day.viaCityIds ?? []),
      ...(day.overnightCityId ? [day.overnightCityId] : []),
      ...day.hotels.map((hotel) => hotel.cityId),
      ...day.legs.flatMap((leg) => [leg.fromCityId, leg.toCityId]),
    ]),
  );
}
function selectedDates(
  unit: WebsiteBusinessUnit,
  dates?: string[] | null,
): string[] | null {
  if (!dates) return null;
  if (unit !== 'website')
    fail(
      'VALIDATION_ERROR',
      '自选服务日仅适用于独立站业务',
      HttpStatus.BAD_REQUEST,
    );
  return [...dates].sort();
}
function duplicate(values: string[]): boolean {
  return new Set(values).size !== values.length;
}

@Injectable()
export class WebsiteService {
  constructor(private readonly db: DataSource) {}

  private hasPermission(user: AuthenticatedUser, permission: string) {
    return (
      ['linxi', 'website', 'headquarters'].includes(user.scope) &&
      user.permissions.includes(permission)
    );
  }
  canListInquiries(user: AuthenticatedUser) {
    return this.hasPermission(user, 'website:inquiry:list');
  }
  private permission(user: AuthenticatedUser, permission: string) {
    if (!this.hasPermission(user, permission))
      fail('AUTH_FORBIDDEN', '无独立站访问权限', HttpStatus.FORBIDDEN);
  }
  private businessUnit(
    user: AuthenticatedUser,
    requested?: WebsiteBusinessUnit,
  ): WebsiteBusinessUnit {
    if (user.scope === 'headquarters') {
      if (!requested)
        fail('VALIDATION_ERROR', '请选择业务部', HttpStatus.BAD_REQUEST);
      return requested;
    }
    if (
      !['linxi', 'website'].includes(user.scope) ||
      (requested && requested !== user.scope)
    )
      fail('AUTH_FORBIDDEN', '不能访问其他业务', HttpStatus.FORBIDDEN);
    return user.scope as WebsiteBusinessUnit;
  }
  private allInquiries(user: AuthenticatedUser) {
    return (
      user.scope === 'headquarters' || user.roles.includes('BUSINESS_MANAGER')
    );
  }
  private async mutable(inquiry: WebsiteInquiry, manager: EntityManager) {
    if (['lost', 'archived'].includes(inquiry.status))
      fail('INQUIRY_READ_ONLY', '已结束询盘只读', HttpStatus.CONFLICT);
    await assertNoActiveTour(manager, 'website', inquiry.id);
  }
  private draft(itinerary: WebsiteItinerary) {
    if (itinerary.status !== 'draft')
      fail(
        'ITINERARY_READ_ONLY',
        '已确认报价的行程只能复制后修改',
        HttpStatus.CONFLICT,
      );
  }
  private version(current: number, expected: number, itinerary = false) {
    if (current !== expected)
      fail(
        itinerary ? 'ITINERARY_VERSION_CONFLICT' : 'INQUIRY_VERSION_CONFLICT',
        '记录已更新，请重新加载',
        HttpStatus.CONFLICT,
        { currentVersion: current },
      );
  }
  private requireNightlyPricingFields(
    itinerary: WebsiteItinerary,
    input: WebsiteUpdateItineraryDto,
  ) {
    if (
      input.hotelPricingMode !== undefined &&
      input.nightlyShowHotelPrice !== undefined &&
      input.nightlyVehiclePrices !== undefined
    )
      return;

    const days = [
      ...itinerary.days,
      ...(itinerary.deletedDays ?? []).map(({ day }) => day),
    ];
    if (
      itinerary.hotelPricingMode === 'nightly' ||
      itinerary.nightlyShowHotelPrice ||
      itinerary.nightlyVehiclePrices?.length ||
      days.some((day) =>
        day.hotels.some(
          (hotel) =>
            hotel.nightlyOnly ||
            hotel.nightlySelected != null ||
            hotel.nightlyRooms != null ||
            hotel.nightlyRate != null,
        ),
      )
    )
      fail(
        'ITINERARY_VERSION_CONFLICT',
        '页面版本已更新，请刷新浏览器后再编辑逐晚住宿报价',
        HttpStatus.CONFLICT,
        { currentVersion: itinerary.version },
      );
  }
  private transferColumn(offset: number) {
    return `($${offset + 1}::boolean AND NOT EXISTS(
          SELECT 1 FROM mail_threads mt WHERE mt.inquiry_id=i.id AND
          (NOT $${offset + 2}::boolean OR mt.assignment_locked OR EXISTS(SELECT 1 FROM mail_messages mm WHERE mm.thread_id=mt.id AND mm.state IN ('preparing','sending','unknown')))
        ) AND NOT EXISTS(
          SELECT 1 FROM whatsapp_conversations wc WHERE wc.inquiry_id=i.id AND
          (NOT $${offset + 3}::boolean OR wc.assignment_locked_at IS NOT NULL OR wc.state='archived'
           OR EXISTS(SELECT 1 FROM direct_ledgers dl WHERE dl.website_inquiry_id=i.id)
           OR EXISTS(SELECT 1 FROM tours t WHERE t.source_module='website' AND t.inquiry_id=i.id))
        ))`;
  }

  private transferFlags(user: AuthenticatedUser) {
    return [
      user.permissions.includes('website:inquiry:transfer'),
      user.permissions.includes('mail:thread:assign'),
      chatManager(user) &&
        user.permissions.includes('whatsapp:conversation:assign'),
    ];
  }

  async mailInquiryTransferBlock(
    id: string,
    user: AuthenticatedUser,
    manager: EntityManager,
  ) {
    if (
      !user.permissions.includes('website:inquiry:list') ||
      !user.permissions.includes('website:inquiry:transfer')
    )
      return 'inquiry_permission';
    const row = await this.findInquiry(id, user, manager);
    if (!row) return 'inquiry_transfer';
    if (row.hasActiveTour) return 'locked';
    if (row.status === 'archived') return 'inquiry_archived';
    if (row.status === 'lost') return 'inquiry_lost';
    return this.inquiryResponse(row, user).canTransfer
      ? null
      : 'inquiry_transfer';
  }

  private async findInquiry(
    id: string,
    user: AuthenticatedUser,
    manager = this.db.manager,
    lock = false,
  ) {
    const params: unknown[] = [id];
    let scope =
      user.scope === 'headquarters'
        ? ''
        : ` AND i.business_unit=$${params.push(this.businessUnit(user))}`;
    if (!this.allInquiries(user))
      scope += ` AND i.owner_id=$${params.push(user.id)}`;
    const rows = await manager.query<WebsiteInquiry[]>(
      `SELECT ${inquiryColumns},${this.transferColumn(params.length)} AS "canTransfer" FROM website_inquiries i
      WHERE i.deleted_at IS NULL AND i.id=$1${scope}${lock ? ' FOR UPDATE OF i' : ''}`,
      [...params, ...this.transferFlags(user)],
    );
    return rows[0];
  }

  async inquiry(
    id: string,
    user: AuthenticatedUser,
    manager = this.db.manager,
    lock = false,
  ): Promise<WebsiteInquiry> {
    this.permission(user, 'website:inquiry:list');
    const row = await this.findInquiry(id, user, manager, lock);
    if (!row)
      fail('INQUIRY_NOT_FOUND', '独立站询盘不存在', HttpStatus.NOT_FOUND);
    return this.inquiryResponse(row, user);
  }
  private inquiryResponse(
    row: WebsiteInquiry,
    user: AuthenticatedUser,
  ): WebsiteInquiry {
    return {
      ...row,
      canCreateItinerary:
        user.permissions.includes('website:itinerary:create') &&
        !row.hasActiveTour &&
        !['archived', 'lost'].includes(row.status),
      canEdit:
        !row.hasActiveTour &&
        !['archived', 'lost'].includes(row.status) &&
        user.permissions.includes('website:inquiry:update'),
      canArchive:
        !row.hasActiveTour &&
        !['archived', 'lost'].includes(row.status) &&
        user.permissions.includes('website:inquiry:archive'),
      canTransfer:
        user.permissions.includes('website:inquiry:transfer') &&
        Boolean(row.canTransfer) &&
        !row.hasActiveTour &&
        !['archived', 'lost'].includes(row.status),
      canDelete:
        !row.hasActiveTour &&
        canDeleteInquiry(user, row.ownerId, 'website:inquiry:delete'),
    };
  }
  async itinerary(
    id: string,
    user: AuthenticatedUser,
    manager = this.db.manager,
    lock = false,
  ) {
    this.permission(user, 'website:itinerary:list');
    const initial = await manager.query<{ inquiryId: string }[]>(
      'SELECT inquiry_id AS "inquiryId" FROM website_itineraries WHERE id=$1',
      [id],
    );
    if (!initial[0])
      fail('ITINERARY_NOT_FOUND', '独立站行程不存在', HttpStatus.NOT_FOUND);
    // Every writer locks inquiry before itinerary, including confirmation and copy.
    const inquiry = await this.inquiry(
      initial[0].inquiryId,
      user,
      manager,
      lock,
    );
    const rows = await manager.query<ItineraryRow[]>(
      `SELECT ${itineraryColumns} FROM website_itineraries WHERE id=$1${lock ? ' FOR UPDATE' : ''}`,
      [id],
    );
    if (!rows[0])
      fail('ITINERARY_NOT_FOUND', '独立站行程不存在', HttpStatus.NOT_FOUND);
    const itinerary: WebsiteItinerary = {
      ...rows[0],
      ...(await loadWebsiteDetails(manager, id)),
    };
    return { inquiry, itinerary };
  }
  private readonly immutableConfigCache = new Map<string, WebsiteConfig>();
  private cacheVersion(key: string, config: WebsiteConfig) {
    this.immutableConfigCache.delete(key);
    this.immutableConfigCache.set(key, config);
    if (this.immutableConfigCache.size > 16) {
      const oldest = this.immutableConfigCache.keys().next().value;
      if (oldest !== undefined) this.immutableConfigCache.delete(oldest);
    }
  }
  async config(
    manager: EntityManager,
    businessUnit: WebsiteBusinessUnit,
    version?: number,
  ): Promise<WebsiteConfig> {
    const cacheable =
      version !== undefined && !manager.queryRunner?.isTransactionActive;
    const cacheKey = cacheable ? `${businessUnit}:${version}` : '';
    if (cacheable) {
      const hit = this.immutableConfigCache.get(cacheKey);
      if (hit) {
        this.cacheVersion(cacheKey, hit);
        return hit;
      }
    }
    const rows = await manager.query<{ config: WebsiteConfig }[]>(
      version === undefined
        ? "SELECT v.config-'catalog' AS config FROM website_config_versions v JOIN website_config_current c ON c.version=v.version WHERE c.business_unit=$1"
        : "SELECT config-'catalog' AS config FROM website_config_versions WHERE business_unit=$1 AND version=$2",
      version === undefined ? [businessUnit] : [businessUnit, version],
    );
    if (!rows[0])
      fail('NOT_FOUND', '独立站资源版本不存在', HttpStatus.NOT_FOUND, {
        configVersion: version,
      });
    if (cacheable) this.cacheVersion(cacheKey, rows[0].config);
    return rows[0].config;
  }
  async getConfig(
    user: AuthenticatedUser,
    version?: number,
    businessUnit?: WebsiteBusinessUnit,
  ) {
    this.permission(user, 'website:config:list');
    return this.config(
      this.db.manager,
      this.businessUnit(user, businessUnit),
      version,
    );
  }
  private configGroup(group: string): WebsiteConfigGroup {
    if (!Object.hasOwn(configRecordTypes, group))
      fail('VALIDATION_ERROR', '未知配置分组', HttpStatus.BAD_REQUEST);
    return group as WebsiteConfigGroup;
  }
  private async configPage(
    requestedGroup: string,
    query: WebsiteConfigListQuery,
    user: AuthenticatedUser,
  ) {
    this.permission(user, 'website:config:list');
    const businessUnit = this.businessUnit(user, query.businessUnit);
    const group = this.configGroup(requestedGroup);
    if (
      group !== 'routes' &&
      (query.fromCityId || query.toCityId || query.mode)
    )
      fail(
        'VALIDATION_ERROR',
        '此配置分组不支持交通筛选',
        HttpStatus.BAD_REQUEST,
      );
    if (query.cityId && !['attractions', 'hotels', 'patterns'].includes(group))
      fail(
        'VALIDATION_ERROR',
        '此配置分组不支持城市筛选',
        HttpStatus.BAD_REQUEST,
      );
    const [result] = await this.db.manager.query<
      Array<{ version: number; total: number; list: WebsiteConfigRecord[] }>
    >(
      `WITH snapshot AS (
        SELECT version,config FROM website_config_versions
        WHERE business_unit=$1 AND version=COALESCE($2::integer,
          (SELECT version FROM website_config_current WHERE business_unit=$1))
      ), matches AS (
        SELECT item,ordinality FROM snapshot,
          jsonb_array_elements(config->($3::text)) WITH ORDINALITY AS entry(item,ordinality)
        WHERE ($4::text IS NULL OR strpos(lower(concat_ws(' ',item->>'nameZh',item->>'nameEn',item->>'name',item->>'code',CASE WHEN $3='routes' THEN concat_ws(' ',item->>'mode',item->>'vehicleOptions',
          (SELECT string_agg(split_part(o->>'vehicleType','_',1)||'座',' ') FROM jsonb_array_elements(item->'vehicleOptions') o
            WHERE o->>'vehicleType' ~ '^[1-9][0-9]*_seat$')) END,
          CASE WHEN $3='routes' THEN (SELECT string_agg(concat_ws(' ',c->>'nameZh',c->>'nameEn'),' ') FROM jsonb_array_elements(config->'cities') c WHERE c->>'id' IN (item->>'fromCityId',item->>'toCityId')) END)),lower($4))>0)
          AND ($5::text IS NULL OR item->>'cityId'=$5)
          AND ($6::text IS NULL OR item->>'id'<>$6)
          AND ($9::text IS NULL OR item->>'status'=$9)
          AND ($10::text IS NULL OR item->>'fromCityId'=$10)
          AND ($11::text IS NULL OR item->>'toCityId'=$11)
          AND ($12::text IS NULL OR item->>'mode'=$12)
      ), page AS (
        SELECT item,ordinality FROM matches ORDER BY ordinality LIMIT $7 OFFSET $8
      )
      SELECT version,(SELECT count(*)::integer FROM matches) AS total,
        COALESCE((SELECT jsonb_agg(item ORDER BY ordinality) FROM page),'[]'::jsonb) AS list
      FROM snapshot`,
      [
        businessUnit,
        query.version ?? null,
        group,
        query.keyword?.trim() || null,
        query.cityId ?? null,
        query.excludeId ?? null,
        query.pageSize,
        (query.page - 1) * query.pageSize,
        query.status ?? null,
        query.fromCityId ?? null,
        query.toCityId ?? null,
        query.mode ?? null,
      ],
    );
    if (!result)
      fail('NOT_FOUND', '独立站资源版本不存在', HttpStatus.NOT_FOUND);
    return { ...result, page: query.page, pageSize: query.pageSize };
  }
  async configOptions(
    group: string,
    query: WebsiteConfigListQuery,
    user: AuthenticatedUser,
  ) {
    const result = await this.configRecords(group, query, user);
    return {
      version: result.version,
      total: result.total,
      page: result.page,
      pageSize: result.pageSize,
      list: result.list.map((item) => ({
        id: item.id,
        value: 'code' in item ? item.code : item.id,
        label:
          'code' in item
            ? item.code
            : 'vehicleOptions' in item && item.vehicleOptions?.length
              ? `${item.nameZh} · ${item.vehicleOptions.map((option) => websiteTransportVehicleLabel(option.vehicleType, 'zh')).join(' / ')}`
              : item.nameZh,
      })),
    };
  }
  async configRecords(
    group: string,
    query: WebsiteConfigListQuery,
    user: AuthenticatedUser,
  ) {
    const result = await this.configPage(group, query, user);
    const ids = new Set<string>();
    for (const item of result.list) {
      if ('cityId' in item) ids.add(item.cityId);
      if ('fromCityId' in item) {
        ids.add(item.fromCityId);
        ids.add(item.toCityId);
      }
      if ('parentId' in item && item.parentId) ids.add(item.parentId);
      if ('attractionIds' in item)
        item.attractionIds.forEach((id) => ids.add(id));
      if ('days' in item)
        item.days.forEach((day) => {
          ids.add(day.cityId);
          if (day.patternId) ids.add(day.patternId);
        });
    }
    const references: Record<string, string> = {};
    if (ids.size) {
      const rows = await this.db.manager.query<
        Array<{ id: string; name: string }>
      >(
        `SELECT item->>'id' AS id,item->>'nameZh' AS name FROM website_config_versions v,
          jsonb_array_elements((v.config->'cities')||(v.config->'attractions')||(v.config->'patterns')) AS item
        WHERE v.business_unit=$1 AND v.version=$2 AND item->>'id'=ANY($3::text[])`,
        [this.businessUnit(user, query.businessUnit), result.version, [...ids]],
      );
      rows.forEach((row) => {
        references[row.id] = row.name;
      });
    }
    return { ...result, references };
  }

  private websiteOnly(
    user: AuthenticatedUser,
    requested?: WebsiteBusinessUnit,
  ) {
    if (this.businessUnit(user, requested) !== 'website')
      fail('AUTH_FORBIDDEN', '仅限独立站资源', HttpStatus.FORBIDDEN);
  }
  async snapshot(
    manager: EntityManager,
    businessUnit: WebsiteBusinessUnit,
    version?: number,
  ) {
    const [row] = await manager.query<{ config: Snapshot }[]>(
      `SELECT config FROM website_config_versions WHERE business_unit=$1 AND version=COALESCE($2::integer,(SELECT version FROM website_config_current WHERE business_unit=$1))`,
      [businessUnit, version ?? null],
    );
    if (!row) fail('NOT_FOUND', '独立站资源版本不存在', HttpStatus.NOT_FOUND);
    const { catalog = emptyCatalog(), ...config } = row.config;
    return { config, catalog };
  }
  async catalog(
    group: string,
    query: unknown,
    user: AuthenticatedUser,
    id?: string,
  ) {
    this.permission(user, 'website:config:list');
    const q = parse(querySchema, query);
    this.websiteOnly(user, q.businessUnit);
    const { config, catalog } = await this.snapshot(
      this.db.manager,
      'website',
      q.version,
    );
    return readCatalog(config, catalog, group, q, id);
  }
  private async lockedConfig(
    manager: EntityManager,
    businessUnit: WebsiteBusinessUnit,
    version: number,
  ) {
    await manager.query(
      'SELECT id FROM website_config_current WHERE business_unit=$1 FOR UPDATE',
      [businessUnit],
    );
    const { config: old, catalog } = await this.snapshot(manager, businessUnit);
    if (old.version !== version)
      fail('CONFLICT', '配置已更新，请重新加载', HttpStatus.CONFLICT, {
        currentVersion: old.version,
      });
    return { old, catalog };
  }
  async mutateConfigRecord(
    action: 'create' | 'update' | 'delete',
    requestedGroup: string,
    id: string | undefined,
    input: WebsiteConfigVersionDto | WebsiteConfigRecordDto,
    user: AuthenticatedUser,
    requested?: WebsiteBusinessUnit,
  ) {
    this.permission(user, 'website:config:update');
    const businessUnit = this.businessUnit(user, requested);

    const profile = 'profile' in input ? input.profile : undefined;
    if (profile !== undefined || Object.hasOwn(standalone, requestedGroup))
      this.websiteOnly(user, requested);
    if (Object.hasOwn(standalone, requestedGroup)) {
      if (profile !== undefined) reject('独立记录不支持 profile');
      return this.db.transaction(async (manager) => {
        const { old, catalog } = await this.lockedConfig(
          manager,
          businessUnit,
          input.version,
        );
        const next = structuredClone(catalog);
        const target = editStandalone(
          next,
          old,
          requestedGroup,
          action,
          id,
          'record' in input ? input.record : undefined,
        );
        const saved = await this.appendConfig(
          manager,
          old,
          user,
          businessUnit,
          next,
          catalog,
        );
        return { version: saved.version, id: target, group: requestedGroup };
      });
    }
    const group = this.configGroup(requestedGroup);
    let record: WebsiteConfigRecord | undefined;
    if ('record' in input) {
      record = plainToInstance(configRecordTypes[group], input.record);
      const errors = validateSync(record, {
        whitelist: true,
        forbidNonWhitelisted: true,
      });
      if (errors.length) throw createValidationException(errors);
      if (action === 'update' && record.id !== id)
        fail(
          'VALIDATION_ERROR',
          '记录 ID 与路径不一致',
          HttpStatus.BAD_REQUEST,
        );
    }
    return this.db.transaction(async (manager) => {
      const { old, catalog } = await this.lockedConfig(
        manager,
        businessUnit,
        input.version,
      );
      const updated = structuredClone(catalog);
      if (profile !== undefined && record)
        editProfile(updated, group, record.id, profile);
      const next = structuredClone(old);
      const records: WebsiteConfigRecord[] = next[group];
      const index = records.findIndex((item) => item.id === (record?.id ?? id));
      if (action === 'create') {
        if (
          (Object.keys(configRecordTypes) as WebsiteConfigGroup[]).some((key) =>
            next[key].some((item) => item.id === record?.id),
          )
        )
          fail('CONFLICT', '配置记录 ID 已存在', HttpStatus.CONFLICT);
        if (records.length >= configGroupLimits[group])
          fail('VALIDATION_ERROR', '配置数量超过上限', HttpStatus.BAD_REQUEST);
        records.push(record!);
      } else {
        if (index < 0)
          fail('NOT_FOUND', '配置记录不存在', HttpStatus.NOT_FOUND);
        if (action === 'delete') records.splice(index, 1);
        else records.splice(index, 1, record!);
      }
      const saved = await this.writeConfig(
        manager,
        next,
        old,
        user,
        businessUnit,
        updated,
        catalog,
      );
      return { version: saved.version, id: record?.id ?? id, group };
    });
  }
  private configReferences(config: WebsiteConfig): ResourceReference[] {
    return [
      ...config.cities.flatMap((c) =>
        c.resourceId
          ? [
              {
                key: `city:${c.id}:${c.resourceId}`,
                kind: 'city' as const,
                id: c.resourceId,
              },
            ]
          : [],
      ),
      ...config.hotels.flatMap((h) =>
        h.resourceId
          ? [
              {
                key: `hotel:${h.id}:${h.resourceId}`,
                kind: 'hotel' as const,
                id: h.resourceId,
              },
            ]
          : [],
      ),
      ...config.attractions.flatMap((a) =>
        a.resourceId
          ? [
              {
                key: `attraction:${a.id}:${a.resourceId}`,
                kind: 'attraction' as const,
                id: a.resourceId,
              },
            ]
          : [],
      ),
    ];
  }
  private planReferences(
    input: WebsiteItineraryInput,
    config: WebsiteConfig,
  ): ResourceReference[] {
    const cityIds = referencedCityIds(input.days);
    const attractionIds = new Set(
      input.days.flatMap((d) =>
        d.items.flatMap((i) => (i.attractionId ? [i.attractionId] : [])),
      ),
    );
    const refs = this.configReferences({
      ...config,
      cities: config.cities.filter((city) => cityIds.has(city.id)),
      attractions: config.attractions.filter((attraction) =>
        attractionIds.has(attraction.id),
      ),
      hotels: [],
    });
    return [
      ...refs,
      ...input.days.flatMap((d) => [
        ...d.hotels.flatMap((h) =>
          h.resourceId
            ? [
                {
                  key: `hotel:${h.id}:${h.resourceId}`,
                  kind: 'hotel' as const,
                  id: h.resourceId,
                },
              ]
            : [],
        ),
        ...d.meals.flatMap((m) =>
          m.resourceId
            ? [
                {
                  key: `restaurant:${m.id}:${m.resourceId}`,
                  kind: 'restaurant' as const,
                  id: m.resourceId,
                },
              ]
            : [],
        ),
      ]),
    ];
  }
  private async resourceIssues(
    manager: EntityManager,
    refs: ResourceReference[],
    oldRefs?: ResourceReference[],
  ) {
    const retained = new Set(oldRefs?.map((r) => r.key));
    const issues: WebsiteValidation[] = [];
    for (const kind of Object.keys(resourceTables) as ResourceKind[]) {
      const selected = refs.filter((r) => r.kind === kind);
      if (!selected.length) continue;
      const rows = await manager.query<
        { id: string; status: string; deleted: boolean }[]
      >(
        `SELECT id,status,deleted_at IS NOT NULL AS deleted FROM ${resourceTables[kind]} WHERE id=ANY($1::uuid[])${manager.queryRunner?.isTransactionActive ? ' FOR SHARE' : ''}`,
        [[...new Set(selected.map((r) => r.id))]],
      );
      const rowsById = new Map(rows.map((r) => [r.id, r]));
      for (const ref of selected) {
        const row = rowsById.get(ref.id);
        if (
          !row ||
          row.deleted ||
          (oldRefs !== undefined &&
            !retained.has(ref.key) &&
            row.status !== 'enabled')
        )
          issues.push({
            code: 'RESOURCE_INVALID',
            severity: 'ERROR',
            message: `${kind}资源不可用：${ref.id}`,
          });
      }
    }
    return issues;
  }
  async saveConfig(
    input: WebsiteConfig,
    user: AuthenticatedUser,
    requested?: WebsiteBusinessUnit,
  ) {
    this.permission(user, 'website:config:update');
    const businessUnit = this.businessUnit(user, requested);
    return this.db.transaction(async (manager) => {
      const { old, catalog } = await this.lockedConfig(
        manager,
        businessUnit,
        input.version,
      );
      return this.writeConfig(
        manager,
        input,
        old,
        user,
        businessUnit,
        structuredClone(catalog),
        catalog,
      );
    });
  }
  private async writeConfig(
    manager: EntityManager,
    input: WebsiteConfig,
    old: WebsiteConfig,
    user: AuthenticatedUser,
    businessUnit: WebsiteBusinessUnit,
    catalog: Catalog,
    previous: Catalog,
  ) {
    if (businessUnit === 'website') {
      // Keep the optional site-specific address if the linked resource has no usable address.
      for (const group of ['hotels', 'attractions'] as const) {
        const prior = new Map(
          old[group].map((item) => [item.id, item.address] as const),
        );
        const ids = input[group].flatMap((item) =>
          item.resourceId ? [item.resourceId] : [],
        );
        const addresses = ids.length
          ? await manager.query<{ id: string; address: string }[]>(
              `SELECT id,address FROM ${group === 'hotels' ? 'resource_hotels' : 'resource_attractions'} WHERE id=ANY($1::uuid[]) AND deleted_at IS NULL`,
              [ids],
            )
          : [];
        const publicAddress = new Map(
          addresses.map((a) => [a.id, a.address?.trim()]),
        );
        for (const item of input[group]) {
          item.address =
            publicAddress.get(item.resourceId ?? '') ||
            (item.address ?? prior.get(item.id) ?? '');
        }
      }
      const before = new Map(
        [...old.attractions, ...old.cities].map((item) => [
          item.id,
          item.imageId,
        ]),
      );
      for (const item of [...input.attractions, ...input.cities])
        if (item.imageId === undefined && before.get(item.id))
          item.imageId = before.get(item.id);
    }
    const assets = [
      ...new Set(
        [...input.cities, ...input.attractions].flatMap((r) =>
          r.imageId ? [r.imageId] : [],
        ),
      ),
    ];
    if (assets.length) {
      const rows = await manager.query<{ id: string }[]>(
        "SELECT r.id FROM trip_card_images p JOIN oss_resources r ON p.asset_id=r.id WHERE r.id=ANY($1::uuid[]) AND r.state='ready' FOR SHARE OF r",
        [assets],
      );
      if (businessUnit !== 'website' || rows.length !== assets.length)
        invalid('行程图片不可用');
    }
    if (businessUnit === 'website') projectAttractionPrices(input, catalog);
    validateWebsiteConfig(input);
    const issues = await this.resourceIssues(
      manager,
      this.configReferences(input),
      this.configReferences(old),
    );
    if (issues.length) invalid('配置引用的基础资源不可用', { issues });

    retainProfiles(catalog, input);
    return this.appendConfig(
      manager,
      input,
      user,
      businessUnit,
      catalog,
      previous,
    );
  }
  private async appendConfig(
    manager: EntityManager,
    input: WebsiteConfig,
    user: AuthenticatedUser,
    businessUnit: WebsiteBusinessUnit,
    catalog: Catalog,
    previous: Catalog,
  ) {
    const hasCatalog =
      businessUnit === 'website' &&
      Object.values(catalog).some((rows) => rows.length);
    if (hasCatalog) validateCatalog(input, catalog, previous);
    const [next] = await manager.query<Array<{ version: number }>>(
      "SELECT nextval('website_config_version_seq')::integer AS version",
    );
    const saved: WebsiteConfig = { ...input, version: next.version };
    await manager.query(
      'INSERT INTO website_config_versions(version,config,created_by,business_unit) VALUES($1,$2::jsonb,$3,$4)',
      [
        saved.version,
        JSON.stringify(hasCatalog ? { ...saved, catalog } : saved),
        user.id,
        businessUnit,
      ],
    );
    await manager.query(
      'UPDATE website_config_current SET version=$1 WHERE business_unit=$2',
      [saved.version, businessUnit],
    );
    return saved;
  }

  private async owner(
    manager: EntityManager,
    id: string,
    businessUnit: WebsiteBusinessUnit,
  ): Promise<OwnerOption> {
    const user = await manager
      .createQueryBuilder(UserEntity, 'u')
      .where('u.id=:id', { id })
      .setLock('pessimistic_write')
      .getOne();
    const eligible = await manager.query<{ id: string }[]>(
      `SELECT i.id FROM user_identities i
      JOIN identity_roles ir ON ir.identity_id=i.id JOIN roles r ON r.id=ir.role_id
      WHERE i.user_id=$1 AND i.scope=$2 AND r.code='COORDINATOR' AND r.is_enabled=true`,
      [id, businessUnit],
    );
    if (
      !user ||
      user.status !== UserStatus.Enabled ||
      user.deletedAt ||
      !eligible.length
    )
      fail(
        'INQUIRY_OWNER_INVALID',
        '负责人必须是启用的独立站计调',
        HttpStatus.BAD_REQUEST,
      );
    return { id: user.id, name: user.nickname, username: user.username };
  }
  async owners(
    user: AuthenticatedUser,
    requested?: WebsiteBusinessUnit,
    manager = this.db.manager,
  ): Promise<OwnerOption[]> {
    this.permission(user, 'website:inquiry:list');
    const businessUnit = this.businessUnit(user, requested);
    const scope = this.allInquiries(user) ? '' : ' AND u.id=$2';
    return manager.query<OwnerOption[]>(
      `SELECT DISTINCT u.id,u.nickname AS name,u.username FROM users u
      JOIN user_identities i ON i.user_id=u.id JOIN identity_roles ir ON ir.identity_id=i.id JOIN roles r ON r.id=ir.role_id
      WHERE u.deleted_at IS NULL AND u.status='enabled' AND i.scope=$1
      AND r.code='COORDINATOR' AND r.is_enabled=true${scope} ORDER BY name,id`,
      scope ? [businessUnit, user.id] : [businessUnit],
    );
  }
  private inquiryScope(
    user: AuthenticatedUser,
    params: unknown[],
    businessUnit?: WebsiteBusinessUnit,
  ) {
    this.permission(user, 'website:inquiry:list');
    const clauses: string[] = ['i.deleted_at IS NULL'];
    if (user.scope !== 'headquarters' || businessUnit)
      clauses.push(
        `i.business_unit=$${params.push(this.businessUnit(user, businessUnit))}`,
      );
    if (!this.allInquiries(user))
      clauses.push(`i.owner_id=$${params.push(user.id)}`);
    return clauses;
  }
  async countByStatus(user: AuthenticatedUser) {
    const params: unknown[] = [];
    const clauses = this.inquiryScope(user, params);
    clauses.push("i.status IN ('new','planning','quoted')");
    return this.db.manager.query<{ status: string; count: string }[]>(
      `SELECT i.status, COUNT(*) AS count FROM website_inquiries i
       WHERE ${clauses.join(' AND ')} GROUP BY i.status`,
      params,
    );
  }
  async countCreatedByDate(
    from: string,
    until: string,
    user: AuthenticatedUser,
  ) {
    const params: unknown[] = [];
    const clauses = this.inquiryScope(user, params);
    clauses.push(
      `i.created_at >= $${params.push(`${from}T00:00:00+08:00`)}::timestamptz`,
      `i.created_at < $${params.push(`${until}T00:00:00+08:00`)}::timestamptz`,
    );
    return this.db.manager.query<{ date: string; count: string }[]>(
      `SELECT to_char(i.created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS date,
       COUNT(*) AS count FROM website_inquiries i WHERE ${clauses.join(' AND ')} GROUP BY 1`,
      params,
    );
  }
  async list(query: WebsiteInquiryQuery, user: AuthenticatedUser) {
    const params: unknown[] = [];
    const clauses = this.inquiryScope(user, params, query.businessUnit);
    if (query.ownerId)
      clauses.push(`i.owner_id=$${params.push(query.ownerId)}`);
    if (query.status) clauses.push(`i.status=$${params.push(query.status)}`);
    if (query.keyword) {
      const p = params.push(`%${query.keyword}%`);
      clauses.push(
        `(i.code ILIKE $${p} OR i.customer_name ILIKE $${p} OR i.requirements ILIKE $${p})`,
      );
    }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const count = await this.db.manager.query<{ total: string }[]>(
      `SELECT count(*)::text AS total FROM website_inquiries i${where}`,
      params,
    );
    const paging = [
      ...params,
      query.pageSize,
      (query.page - 1) * query.pageSize,
    ];
    const list = await this.db.manager.query<WebsiteInquiry[]>(
      `SELECT ${inquiryColumns},${this.transferColumn(params.length + 2)} AS "canTransfer" FROM website_inquiries i${where}
      ORDER BY i.created_at DESC,i.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...paging, ...this.transferFlags(user)],
    );
    return {
      list: list.map((row) => this.inquiryResponse(row, user)),
      total: Number(count[0].total),
      page: query.page,
      pageSize: query.pageSize,
    };
  }
  async detail(id: string, user: AuthenticatedUser) {
    const inquiry = await this.inquiry(id, user);
    if (
      inquiry.businessUnit === 'website' &&
      user.permissions.includes('mail:thread:list') &&
      (mailManager(user) ||
        (user.scope === 'website' && inquiry.ownerId === user.id))
    ) {
      const [source] = await this.db.query<
        { threadId: string; messageId: string; mailbox: string }[]
      >(
        'SELECT id AS "threadId",source_message_id AS "messageId",mailbox FROM mail_threads t WHERE inquiry_id=$1 AND EXISTS(SELECT 1 FROM mail_messages m WHERE m.id=t.source_message_id AND m.deleted_at IS NULL)',
        [id],
      );
      return { ...inquiry, mailSource: source ?? null };
    }
    return inquiry;
  }
  private async inquiryDestinations(
    manager: EntityManager,
    input: WebsiteInquiryInput,
    businessUnit: WebsiteBusinessUnit,
    old?: WebsiteInquiry,
  ) {
    if (!input.destinations.length) return;
    const config = await this.config(manager, businessUnit);
    for (const id of input.destinations) {
      const city = config.cities.find((c) => c.id === id);
      if (
        !city ||
        (city.status !== 'enabled' && !old?.destinations.includes(id))
      )
        invalid('询盘目的地不是可用的独立站资源城市', { cityId: id });
    }
  }
  private async log(
    manager: EntityManager,
    inquiry: WebsiteInquiry,
    action: WebsiteLogAction,
    user: AuthenticatedUser,
    before: WebsiteInquiry | WebsiteItinerary | undefined,
    after: WebsiteInquiry | WebsiteItinerary,
    options: { detail?: string; metadata?: WebsiteLogMetadata } = {},
  ) {
    const changes = websiteLogChanges(before, after);
    if (before && changes.length === 0) return;
    const isItinerary = 'inquiryId' in after;
    const logNames = await captureLogNames(
      manager,
      changes,
      inquiry.businessUnit,
      before,
      after,
    );
    await manager.query(
      `INSERT INTO website_logs(id,inquiry_id,action,target_id,actor_id,actor_name,detail,
        inquiry_code,operator_username,target_type,target_code,summary,changes,metadata)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb)`,
      [
        randomUUID(),
        inquiry.id,
        action,
        after.id,
        user.id,
        user.nickname,
        options.detail ?? '',
        inquiry.code,
        user.username,
        isItinerary ? 'itinerary' : 'inquiry',
        after.code,
        isItinerary ? after.title : null,
        JSON.stringify(changes),
        JSON.stringify({
          ...options.metadata,
          ...(logNames ? { logNames } : {}),
        }),
      ],
    );
  }
  async create(
    input: WebsiteInquiryInput,
    user: AuthenticatedUser,
    transactionManager?: EntityManager,
  ) {
    this.permission(user, 'website:inquiry:create');
    const businessUnit = this.businessUnit(user, input.businessUnit);
    const dates = selectedDates(businessUnit, input.serviceDates);
    if (input.status && input.status !== 'new') invalid('新询盘状态必须为new');
    const create = async (manager: EntityManager) => {
      let ownerId = input.ownerId;
      const managerRole =
        user.scope === 'headquarters' ||
        user.roles.includes('BUSINESS_MANAGER');
      if (!managerRole) {
        if (ownerId && ownerId !== user.id)
          fail(
            'AUTH_FORBIDDEN',
            '计调不能指定其他负责人',
            HttpStatus.FORBIDDEN,
          );
        ownerId = user.id;
      }
      if (!ownerId)
        fail(
          'INQUIRY_OWNER_INVALID',
          '请选择独立站计调负责人',
          HttpStatus.BAD_REQUEST,
        );
      const owner = await this.owner(manager, ownerId, businessUnit);
      await this.inquiryDestinations(manager, input, businessUnit);
      const country = await requireDictionaryItem(
        manager,
        'country-region',
        input.countryItemId,
      );
      const code = await nextBusinessCode(manager, 'INQ');
      const id = randomUUID();
      await manager.query(
        `INSERT INTO website_inquiries(id,code,customer_name,planned_days,requirements,owner_id,owner,
        contact_info,start_date,pax,destinations,internal_remark,lost_reason,status,
        country_item_id,country_code,country_or_region,business_unit,
        received_at,contact_channel,whatsapp_source_id,website_inquiry_no,landing_page,acquisition_source,service_dates)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'','new',$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
        [
          id,
          code,
          input.customerName,
          dates?.length ?? input.plannedDays,
          input.requirements,
          owner.id,
          owner.name,
          input.contactInfo,
          dates?.[0] ?? input.startDate,
          input.pax,
          input.destinations,
          input.internalRemark,
          country.id,
          country.code,
          country.name,
          businessUnit,
          input.receivedAt,
          input.contactChannel,
          input.whatsappSourceId,
          input.websiteInquiryNo,
          input.landingPage,
          input.acquisitionSource,
          dates,
        ],
      );
      const created = await this.inquiry(id, user, manager);
      await this.log(
        manager,
        created,
        'inquiry_created',
        user,
        undefined,
        created,
      );
      return created;
    };
    return transactionManager
      ? create(transactionManager)
      : this.db.transaction(create);
  }
  async update(
    id: string,
    input: WebsiteUpdateInquiryDto,
    user: AuthenticatedUser,
  ) {
    this.permission(user, 'website:inquiry:update');
    return this.db.transaction(async (manager) => {
      const old = await this.inquiry(id, user, manager, true);
      await this.mutable(old, manager);
      this.version(old.version, input.version);
      const dates = selectedDates(
        old.businessUnit,
        input.serviceDates === undefined
          ? old.serviceDates
          : input.serviceDates,
      );
      if (input.ownerId && input.ownerId !== old.ownerId)
        invalid('负责人变更请使用转交操作');
      const status = input.status ?? old.status;
      if (status !== old.status && status !== 'lost')
        invalid('状态由行程和报价流程推进；结束请使用流失或归档操作');
      if (status === 'lost' && !input.lostReason.trim())
        invalid('请填写流失原因');
      await this.inquiryDestinations(manager, input, old.businessUnit, old);
      const country =
        old.countryItemId === input.countryItemId
          ? {
              id: old.countryItemId,
              code: old.countryCode,
              name: old.countryOrRegion,
            }
          : await requireDictionaryItem(
              manager,
              'country-region',
              input.countryItemId,
            );
      await manager.query(
        `UPDATE website_inquiries SET country_item_id=$12,country_code=$13,country_or_region=$14,customer_name=$2,planned_days=$3,requirements=$4,contact_info=$5,
        start_date=$6,pax=$7,destinations=$8,internal_remark=$9,lost_reason=$10,status=$11,
        received_at=$15,contact_channel=$16,whatsapp_source_id=$17,website_inquiry_no=$18,
        landing_page=$19,acquisition_source=$20,service_dates=$21,version=version+1,updated_at=now() WHERE id=$1`,
        [
          id,
          input.customerName,
          dates?.length ?? input.plannedDays,
          input.requirements,
          input.contactInfo,
          dates?.[0] ?? input.startDate,
          input.pax,
          input.destinations,
          input.internalRemark,
          input.lostReason,
          status,
          country.id,
          country.code,
          country.name,
          input.receivedAt,
          input.contactChannel,
          input.whatsappSourceId,
          input.websiteInquiryNo,
          input.landingPage,
          input.acquisitionSource,
          dates,
        ],
      );
      const updated = await this.inquiry(id, user, manager);
      await this.log(
        manager,
        updated,
        status === 'lost' ? 'inquiry_lost' : 'inquiry_updated',
        user,
        old,
        updated,
        status === 'lost'
          ? {
              detail: input.lostReason,
              metadata: { lostReason: input.lostReason },
            }
          : {},
      );
      return updated;
    });
  }
  async transfer(
    id: string,
    input: WebsiteTransferDto,
    user: AuthenticatedUser,
    transactionManager?: EntityManager,
  ) {
    this.permission(user, 'website:inquiry:transfer');
    const transfer = async (manager: EntityManager) => {
      // Account updates also lock users before checking outstanding inquiries.
      const source = await this.inquiry(id, user, manager);
      const owner = await this.owner(
        manager,
        input.ownerId,
        source.businessUnit,
      );
      const old = await this.inquiry(id, user, manager, true);
      const [chat] = await manager.query<
        { id: string; state: string; locked: boolean }[]
      >(
        `SELECT c.id,c.state,(c.assignment_locked_at IS NOT NULL OR EXISTS(SELECT 1 FROM direct_ledgers WHERE website_inquiry_id=$1)
          OR EXISTS(SELECT 1 FROM tours WHERE source_module='website' AND inquiry_id=$1)) AS locked
         FROM whatsapp_conversations c WHERE c.inquiry_id=$1 FOR UPDATE OF c`,
        [id],
      );
      if (chat) {
        chatPermission(user, 'whatsapp:conversation:assign');
        if (!chatManager(user))
          fail(
            'AUTH_FORBIDDEN',
            '只有主管可改派会话询盘',
            HttpStatus.FORBIDDEN,
          );
        if (chat.locked || chat.state === 'archived')
          fail(
            'CONFLICT',
            '已生成台账、成团或归档的会话不能改派',
            HttpStatus.CONFLICT,
          );
      }
      const [mail] = await manager.query<
        { id: string; assignmentLocked: boolean }[]
      >(
        'SELECT id,assignment_locked AS "assignmentLocked" FROM mail_threads WHERE inquiry_id=$1 FOR UPDATE',
        [id],
      );
      if (mail) {
        requireMail(user, 'mail:thread:assign');
        await assertMailAssignable(manager, mail);
      }
      await this.mutable(old, manager);
      this.version(old.version, input.version);
      if (old.ownerId === owner.id) invalid('新负责人不能与当前负责人相同');
      await manager.query(
        'UPDATE website_inquiries SET owner_id=$2,owner=$3,version=version+1,updated_at=now() WHERE id=$1',
        [id, owner.id, owner.name],
      );
      if (mail)
        await recordMailAssignment(
          manager,
          mail.id,
          old.ownerId,
          owner.id,
          input.reason,
          user.id,
        );
      if (chat) {
        await enqueueWhatsappAssignment(manager, chat.id, old.ownerId);
        await notifyWhatsappChange(manager, {
          conversationId: chat.id,
          reason: 'assign',
        });
      }
      if (chat && !transactionManager) {
        await manager.query(
          `INSERT INTO whatsapp_actions(conversation_id,actor_id,action,details) SELECT id,$2,'assigned',$3::jsonb FROM whatsapp_conversations WHERE inquiry_id=$1`,
          [
            id,
            user.id,
            JSON.stringify({
              previousOwnerId: old.ownerId,
              ownerId: owner.id,
              reason: input.reason,
              origin: 'inquiry',
            }),
          ],
        );
      }
      const updated = await this.inquiry(id, user, manager);
      await this.log(
        manager,
        updated,
        'inquiry_transferred',
        user,
        old,
        updated,
        {
          detail: `${old.owner} → ${owner.name}：${input.reason}`,
          metadata: { transferReason: input.reason },
        },
      );
      return updated;
    };
    return transactionManager
      ? transfer(transactionManager)
      : this.db.transaction(transfer);
  }
  async delete(
    id: string,
    version: number,
    user: AuthenticatedUser,
  ): Promise<void> {
    this.permission(user, 'website:inquiry:delete');
    await this.db.transaction(async (manager) => {
      const row = await this.inquiry(id, user, manager, true);
      if (!canDeleteInquiry(user, row.ownerId, 'website:inquiry:delete'))
        fail(
          'AUTH_FORBIDDEN',
          '只能删除当前本人负责的询盘',
          HttpStatus.FORBIDDEN,
        );
      this.version(row.version, version);
      await assertNoActiveTour(manager, 'website', id);
      await manager.query(
        'UPDATE website_inquiries SET deleted_at=now(),version=version+1,updated_at=now() WHERE id=$1',
        [id],
      );
      await manager.query(
        'UPDATE whatsapp_conversations SET inquiry_id=NULL,version=version+1,updated_at=now() WHERE inquiry_id=$1',
        [id],
      );
      await manager.query(
        'UPDATE mail_threads SET inquiry_id=NULL,version=version+1 WHERE inquiry_id=$1',
        [id],
      );
      await manager.query(
        'UPDATE direct_ledgers SET website_inquiry_id=NULL,version=version+1,updated_at=now() WHERE website_inquiry_id=$1',
        [id],
      );
    });
  }
  async archive(id: string, version: number, user: AuthenticatedUser) {
    this.permission(user, 'website:inquiry:archive');
    return this.db.transaction(async (manager) => {
      const inquiry = await this.inquiry(id, user, manager, true);
      this.version(inquiry.version, version);
      if (inquiry.status === 'archived') return inquiry;
      await this.mutable(inquiry, manager);
      await manager.query(
        "UPDATE website_inquiries SET status='archived',version=version+1,updated_at=now() WHERE id=$1",
        [id],
      );
      const updated = await this.inquiry(id, user, manager);
      await this.log(
        manager,
        updated,
        'inquiry_archived',
        user,
        inquiry,
        updated,
      );
      return updated;
    });
  }
  private async logFilter(query: WebsiteLogQuery, user: AuthenticatedUser) {
    const params: unknown[] = [];
    const clauses = this.inquiryScope(user, params, query.businessUnit);
    if (query.from && query.to && query.from > query.to)
      fail(
        'VALIDATION_ERROR',
        '开始日期不能晚于结束日期',
        HttpStatus.BAD_REQUEST,
      );
    const bind = (value: unknown) => `$${params.push(value)}`;
    if (query.inquiryId) {
      await this.inquiry(query.inquiryId, user);
      clauses.push(`i.id=${bind(query.inquiryId)}`);
    }
    if (query.inquiryCode?.trim()) {
      const pattern = query.inquiryCode.trim().replace(/[\\%_]/g, '\\$&');
      clauses.push(`i.code ILIKE ${bind(`%${pattern}%`)} ESCAPE E'\\\\'`);
    }
    if (query.operatorId) clauses.push(`l.actor_id=${bind(query.operatorId)}`);
    if (query.action) clauses.push(`l.action=${bind(query.action)}`);
    if (query.from)
      clauses.push(
        `l.occurred_at>=${bind(`${query.from}T00:00:00+08:00`)}::timestamptz`,
      );
    if (query.to)
      clauses.push(
        `l.occurred_at<(${bind(query.to)}::date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai'`,
      );
    return {
      params,
      where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    };
  }

  async inquiryLogs(query: WebsiteLogQuery, user: AuthenticatedUser) {
    const { where, params } = await this.logFilter(query, user);
    const [count] = await this.db.manager.query<{ total: string }[]>(
      `SELECT count(*)::text AS total FROM website_logs l
       JOIN website_inquiries i ON i.id=l.inquiry_id ${where}`,
      params,
    );
    const list = await this.db.manager.query<StoredWebsiteLog[]>(
      `SELECT l.id,l.inquiry_id AS "inquiryId",COALESCE(l.inquiry_code,i.code) AS "inquiryCode",
        i.business_unit AS "businessUnit",l.action,
        to_char(l.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "occurredAt",
        l.actor_id AS "operatorId",${userDisplayNameSql('l.actor_id', 'l.actor_name')} AS "operatorName",l.operator_username AS "operatorUsername",
        COALESCE(l.target_type,CASE WHEN l.target_id=i.id THEN 'inquiry' ELSE 'itinerary' END) AS "targetType",
        l.target_id AS "targetId",COALESCE(l.target_code,CASE WHEN l.target_id=i.id THEN i.code ELSE t.code END) AS "targetCode",
        CASE WHEN l.changes IS NULL THEN t.title ELSE l.summary END AS summary,l.detail,l.metadata - 'logNames' AS metadata,l.metadata->'logNames' AS "logNames",l.changes
       FROM website_logs l JOIN website_inquiries i ON i.id=l.inquiry_id
       LEFT JOIN website_itineraries t ON t.id=l.target_id AND t.inquiry_id=i.id
       ${where} ORDER BY l.occurred_at DESC,l.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, query.pageSize, (query.page - 1) * query.pageSize],
    );
    return {
      list: await presentWebsiteLogs(this.db.manager, list),
      total: Number(count.total),
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  async inquiryLogReport(query: WebsiteLogQuery, user: AuthenticatedUser) {
    const { where, params } = await this.logFilter(query, user);
    // One statement keeps aggregate totals and per-action counts on the same snapshot.
    const [totals] = await this.db.manager.query<
      {
        totalOperations: string;
        inquiryCount: string;
        operatorCount: string;
        changedFields: string;
        logsWithoutChanges: string;
        byAction: { action: string; count: number }[];
      }[]
    >(
      `WITH filtered AS (
        SELECT l.* FROM website_logs l JOIN website_inquiries i ON i.id=l.inquiry_id ${where}
      ) SELECT count(*)::text AS "totalOperations",count(DISTINCT inquiry_id)::text AS "inquiryCount",
        count(DISTINCT actor_id)::text AS "operatorCount",
        COALESCE(sum(jsonb_array_length(changes)),0)::text AS "changedFields",
        count(*) FILTER(WHERE changes IS NULL)::text AS "logsWithoutChanges",
        COALESCE((SELECT jsonb_agg(jsonb_build_object('action',action,'count',count) ORDER BY action)
          FROM (SELECT action,count(*) AS count FROM filtered GROUP BY action) counts),'[]'::jsonb) AS "byAction"
        FROM filtered`,
      params,
    );
    const counts = new Map(
      totals.byAction.map((item) => [item.action, item.count]),
    );
    const actions: string[] = [...WEBSITE_LOG_ACTIONS];
    for (const action of counts.keys())
      if (!actions.includes(action)) actions.push(action);
    return {
      totalOperations: Number(totals.totalOperations),
      inquiryCount: Number(totals.inquiryCount),
      operatorCount: Number(totals.operatorCount),
      changedFields: Number(totals.changedFields),
      logsWithoutChanges: Number(totals.logsWithoutChanges),
      byAction: actions.map((action) => ({
        action,
        count: Number(counts.get(action) ?? 0),
      })),
    };
  }

  async inquiryLogOperators(query: WebsiteLogQuery, user: AuthenticatedUser) {
    const { where, params } = await this.logFilter(query, user);
    return this.db.manager.query<
      { id: string; name: string; username: string | null }[]
    >(
      `SELECT DISTINCT ON(l.actor_id) l.actor_id AS id,${userDisplayNameSql('l.actor_id', 'l.actor_name')} AS name,l.operator_username AS username
       FROM website_logs l JOIN website_inquiries i ON i.id=l.inquiry_id ${where}
       ORDER BY l.actor_id,l.occurred_at DESC,l.id DESC`,
      params,
    );
  }

  async itineraries(inquiryId: string, user: AuthenticatedUser) {
    this.permission(user, 'website:itinerary:list');
    const inquiry = await this.inquiry(inquiryId, user);
    const rows = await this.db.manager.query<ItineraryRow[]>(
      `SELECT ${itineraryColumns} FROM website_itineraries WHERE inquiry_id=$1 ORDER BY created_at DESC,id DESC`,
      [inquiryId],
    );
    if (!rows.length) return [];
    const details = await loadWebsiteDetailsBatch(
      this.db.manager,
      rows.map((r) => r.id),
    );
    const versions = [...new Set(rows.map((row) => row.configVersion))];
    const configs = new Map<number, WebsiteConfig>();
    const missing = versions.filter((version) => {
      const cached = this.immutableConfigCache.get(
        `${inquiry.businessUnit}:${version}`,
      );
      if (cached) configs.set(version, cached);
      return !cached;
    });
    if (missing.length) {
      const snapshots = await this.db.manager.query<
        { version: number; config: WebsiteConfig }[]
      >(
        "SELECT version,config-'catalog' AS config FROM website_config_versions WHERE business_unit=$1 AND version=ANY($2::int[])",
        [inquiry.businessUnit, missing],
      );
      for (const { version, config } of snapshots) {
        configs.set(version, config);
        this.cacheVersion(`${inquiry.businessUnit}:${version}`, config);
      }
    }
    return rows.map((row, index) => {
      const config = configs.get(row.configVersion);
      if (!config || row.businessUnit !== inquiry.businessUnit)
        fail('NOT_FOUND', '独立站资源版本不存在', HttpStatus.NOT_FOUND, {
          configVersion: row.configVersion,
        });
      return this.formatItinerary(
        { ...row, ...details[index] },
        inquiry,
        user,
        config,
      );
    });
  }
  async itineraryDetail(id: string, user: AuthenticatedUser) {
    const { inquiry, itinerary } = await this.itinerary(id, user);
    return this.itineraryResponse(itinerary, inquiry, user);
  }
  private async itineraryResponse(
    itinerary: WebsiteItinerary,
    inquiry: WebsiteInquiry,
    user: AuthenticatedUser,
    manager = this.db.manager,
  ): Promise<WebsiteItineraryResponse> {
    const config = await this.config(
      manager,
      itinerary.businessUnit,
      itinerary.configVersion,
    );
    return this.formatItinerary(itinerary, inquiry, user, config);
  }
  private formatItinerary(
    itinerary: WebsiteItinerary,
    inquiry: WebsiteInquiry,
    user: AuthenticatedUser,
    config: WebsiteConfig,
  ): WebsiteItineraryResponse {
    const mutable =
      itinerary.status === 'draft' &&
      !inquiry.hasActiveTour &&
      !['archived', 'lost'].includes(inquiry.status);
    return {
      ...itinerary,
      customerConfirmed: inquiry.confirmedItineraryId === itinerary.id,
      canEditItinerary:
        mutable && user.permissions.includes('website:itinerary:update'),
      canConfirmItinerary:
        mutable && user.permissions.includes('website:itinerary:confirm'),
      canDownloadItinerary: user.permissions.includes(
        'website:itinerary:download',
      ),
      attractionPriceReference: websiteAttractionPriceReference(
        itinerary.days,
        config,
      ),
    };
  }
  private async preparePlan(
    manager: EntityManager,
    input: WebsiteItineraryInput,
    inquiry: WebsiteInquiry,
    old?: WebsiteItinerary,
    validation: 'draft' | 'assistant' | 'quotation' = 'draft',
  ): Promise<WebsiteItineraryInput> {
    const validate = validation !== 'draft';
    const { businessUnit, destinations } = inquiry;
    const nightlyPrices = input.nightlyVehiclePrices ?? [];
    if (
      businessUnit !== 'website' &&
      (input.hotelPricingMode === 'nightly' ||
        input.nightlyShowHotelPrice ||
        nightlyPrices.length)
    )
      invalid('逐晚住宿报价仅适用于独立站询盘');
    if (
      duplicate(nightlyPrices.map(quotationPriceKey)) ||
      nightlyPrices.some(
        (p) =>
          p.hotelTier !== null ||
          p.priceComponents?.some(
            (c) =>
              c.category === 'hotel' && (c.unitPrice !== null || c.showInPdf),
          ),
      )
    )
      invalid('逐晚报价按车型填写，酒店费由住宿明细汇总');
    const inherited = old ? old.serviceDates : inquiry.serviceDates;
    const dates = selectedDates(
      businessUnit,
      input.serviceDates === undefined ? inherited : input.serviceDates,
    );
    if (!old && !sameServiceDates(dates, inquiry.serviceDates))
      invalid('新行程须采用询盘的服务日期');
    if (dates && input.days.some((day) => day.dayNumber > dates.length))
      invalid('逐日行程超出已选服务日期');
    const lastDayNumber = dates?.length ?? input.days.length;
    if (
      input.reorderDraft?.transportCopies?.some(
        (leg) => leg.isAirportPickup || leg.isAirportDropoff,
      )
    )
      invalid('请在安置交通段后标记接机或送机');
    if (dates && old && !sameServiceDates(old.serviceDates, dates)) {
      const byDate = new Map(
        input.days.map((day) => [dates[day.dayNumber - 1], day.id]),
      );
      for (const day of old.days) {
        const date = websiteDayDate(old, day.dayNumber);
        if (date && dates.includes(date) && byDate.get(date) !== day.id)
          invalid('调整服务日期时须保留相同日期的原行程日', {
            date,
            dayId: day.id,
          });
      }
    }
    const config = await this.config(
      manager,
      businessUnit,
      input.configVersion,
    );
    const oldConfig = old
      ? await this.config(manager, businessUnit, old.configVersion)
      : config;
    const originalDates = new Map<string, string | null>();
    if (old?.serviceDates) {
      for (const day of old.days)
        originalDates.set(day.id, websiteDayDate(old, day.dayNumber));
      for (const entry of old.deletedDays ?? [])
        originalDates.set(entry.day.id, entry.originalDate);
    }
    if (old)
      old = {
        ...old,
        days: [
          ...old.days,
          ...(old.deletedDays ?? []).map((entry) => entry.day),
        ],
      };
    const savedDays = new Map(old?.days.map((day) => [day.id, day]));
    const allDays = [
      ...input.days,
      ...(input.deletedDays ?? []).map((entry) => entry.day),
    ].map((day) => ({
      ...day,
      viaCityIds: day.viaCityIds ?? savedDays.get(day.id)?.viaCityIds ?? [],
    }));
    const ids = allDays.flatMap((d) => [
      d.id,
      ...d.items.map((i) => i.id),
      ...d.legs.map((l) => l.id),
      ...d.hotels.map((h) => h.id),
      ...d.meals.map((m) => m.id),
      ...d.services.map((s) => s.id),
    ]);
    if (
      duplicate(ids) ||
      duplicate(input.days.map((d) => String(d.dayNumber))) ||
      duplicate(input.vehiclePrices.map(quotationPriceKey))
    )
      invalid('行程明细 ID、行程日序号、车型与酒店档次组合不能重复');
    this.assertDestinationScope(destinations, allDays, old?.days ?? [], config);
    const retainedCities = referencedCityIds(old?.days ?? []);
    const configCities = new Map(config.cities.map((row) => [row.id, row]));
    const retainedAttractions = new Set(
      old?.days.flatMap((d) => d.items.map((i) => i.attractionId)),
    );
    const retainedRoutes = new Set(
      old?.days.flatMap((d) => d.legs.map((l) => l.routeId)),
    );
    const city = (id: string) => {
      if (!validate) return;
      const row = configCities.get(id);
      if (!row || (!retainedCities.has(id) && row.status !== 'enabled'))
        invalid('行程引用的配置城市不可用', { cityId: id });
    };
    const normalized = allDays.map((day, index) => {
      const saved = savedDays.get(day.id);
      if (businessUnit === 'website' && saved && day.eventOrder?.length) {
        // Remove only references to cards deleted from this same day.
        const removed = new Set(
          [...saved.meals, ...saved.legs, ...saved.hotels].map(
            (card) => card.id,
          ),
        );
        for (const card of [
          ...day.meals,
          ...day.legs,
          ...day.hotels,
          ...day.items,
          ...day.services,
        ])
          removed.delete(card.id);
        day.eventOrder = day.eventOrder.filter((id) => !removed.has(id));
      }
      const internalRemark = day.internalRemark ?? saved?.internalRemark ?? '';
      if (internalRemark && businessUnit !== 'website')
        invalid('行程日内部备注仅适用于独立站询盘');
      if (day.viaCityIds.length && businessUnit !== 'website')
        invalid('途经地仅适用于独立站询盘');
      for (const cityId of day.viaCityIds) {
        const details = { cityId, dayNumber: day.dayNumber };
        if (cityId === day.departCityId || cityId === day.endCityId)
          invalid('途经地不能与当天出发或结束城市重复', details);
        const row = configCities.get(cityId);
        if (
          !row ||
          (row.status !== 'enabled' && !saved?.viaCityIds?.includes(cityId))
        )
          invalid('途经地必须选择行程绑定配置中的启用城市', details);
      }
      const pickupCount = day.legs.filter((leg) => leg.isAirportPickup).length;
      const dropoffCount = day.legs.filter(
        (leg) => leg.isAirportDropoff,
      ).length;
      if (pickupCount || dropoffCount) {
        if (businessUnit !== 'website')
          invalid('接机和送机标记仅适用于独立站询盘');
        if (pickupCount > 1 || dropoffCount > 1)
          invalid('同一天最多可选一个接机交通段、一个送机交通段');
        if (index < input.days.length) {
          if (pickupCount && day.dayNumber !== 1)
            invalid('只有行程首日可以标记接机');
          if (dropoffCount && day.dayNumber !== lastDayNumber)
            invalid('只有行程末日可以标记送机');
        }
      }
      // A draft may keep an endpoint blank. A quotation still needs both.
      const required = validation === 'quotation' && index < input.days.length;
      if (required || day.departCityId) city(day.departCityId);
      if (required || day.endCityId) city(day.endCityId);
      if (day.overnightCityId) city(day.overnightCityId);
      if (
        duplicate(
          day.hotels.filter((h) => !h.nightlyOnly).map((h) => h.tier),
        ) ||
        duplicate(day.meals.map((m) => m.slot))
      )
        invalid('一天内酒店档次或餐食时段不能重复');
      day.hotels.forEach((hotel) => {
        city(hotel.cityId);
        if (
          businessUnit !== 'website' &&
          (hotel.nightlyOnly ||
            hotel.nightlySelected !== undefined ||
            hotel.nightlyRate != null ||
            hotel.nightlyRooms != null)
        )
          invalid('逐晚酒店明细仅适用于独立站询盘');
        if (
          hotel.nightlySelected === undefined &&
          (hotel.nightlyRooms != null || hotel.nightlyRate != null)
        )
          invalid('请指明酒店是否参与逐晚报价');
        if (!hotel.configHotelId) return;
        const configured = config.hotels.find(
          (h) => h.id === hotel.configHotelId,
        );
        const retained =
          old?.configVersion === input.configVersion &&
          old.days.some((d) =>
            d.hotels.some(
              (h) =>
                h.id === hotel.id && h.configHotelId === hotel.configHotelId,
            ),
          );
        if (
          !configured ||
          configured.cityId !== hotel.cityId ||
          (!retained && configured.status !== 'enabled')
        )
          invalid('所选独立站酒店不可用或与住宿城市不一致', {
            configHotelId: hotel.configHotelId,
          });
      });
      day.legs.forEach((leg) => {
        if (leg.mode !== 'private_vehicle' && leg.vehicleType != null)
          invalid('非专车交通段不能填写车型');
        city(leg.fromCityId);
        city(leg.toCityId);
        if (leg.routeId) {
          const route = config.routes.find((r) => r.id === leg.routeId);
          if (
            validate &&
            (!route ||
              (!retainedRoutes.has(route.id) && route.status !== 'enabled'))
          )
            invalid('路线配置不可用', { routeId: leg.routeId });
        }
      });
      const items = day.items.map((item) => {
        if (!item.attractionId) return { ...item };
        const attraction = config.attractions.find(
          (a) => a.id === item.attractionId,
        );
        if (
          validate &&
          (!attraction ||
            (!retainedAttractions.has(attraction.id) &&
              attraction.status !== 'enabled'))
        )
          invalid('景点配置不可用', { attractionId: item.attractionId });
        if (!attraction) return { ...item };
        return {
          ...item,
          nameZh: attraction.nameZh,
          nameEn: attraction.nameEn,
          descriptionZh: attraction.descriptionZh,
          descriptionEn: attraction.descriptionEn,
        };
      });
      const hotels = day.hotels.map((hotel) =>
        hotel.nightlySelected !== undefined && hotel.nightlyRate === undefined
          ? {
              ...hotel,
              nightlyRate:
                config.hotels.find(
                  (h) =>
                    h.id === hotel.configHotelId && h.cityId === hotel.cityId,
                )?.price ?? null,
            }
          : hotel,
      );
      return { ...day, internalRemark, items, hotels };
    });
    const refs = this.planReferences({ ...input, days: normalized }, config);
    const issues = validate
      ? await this.resourceIssues(
          manager,
          refs,
          old ? this.planReferences(old, oldConfig) : [],
        )
      : [];
    if (validate && issues.length)
      invalid('行程引用的共享资源不可用', { issues });
    const days = normalized.slice(0, input.days.length);
    let vehiclePrices: WebsiteItineraryInput['vehiclePrices'];
    let nightlyVehiclePrices: WebsiteItineraryInput['nightlyVehiclePrices'];
    try {
      const normalize = (
        price: WebsiteItineraryInput['vehiclePrices'][number],
      ) => {
        if (price.unitPrice !== null && !price.priceComponents?.length)
          throw new Error('Price components required');
        return normalizeVehiclePrice(price);
      };
      vehiclePrices = input.vehiclePrices.map(normalize);
      nightlyVehiclePrices = nightlyPrices.map(normalize);
    } catch {
      invalid(
        '报价须包含五个不重复的分项，金额须有效且人均合计不超过9999999999.99元',
      );
    }
    return {
      ...input,
      serviceDates: dates,
      startDate: dates?.[0] ?? input.startDate,
      vehiclePrices,
      nightlyVehiclePrices,
      days,
      deletedDays: (input.deletedDays ?? []).map((entry, index) => ({
        ...entry,
        originalDate: originalDates.has(entry.day.id)
          ? originalDates.get(entry.day.id)!
          : entry.originalDate,
        day: normalized[input.days.length + index],
      })),
      duration: dates?.length ?? (days.length || input.duration),
    };
  }
  private assertDestinationScope(
    destinations: string[],
    days: WebsiteDay[],
    savedDays: WebsiteDay[],
    config: WebsiteConfig,
  ) {
    if (!destinations.length) return;
    const allowed = new Set(destinations);
    const savedDaysById = new Map(savedDays.map((day) => [day.id, day]));
    const savedLegs = new Map(
      savedDays.flatMap((day) => day.legs.map((leg) => [leg.id, leg] as const)),
    );
    const savedHotels = new Map(
      savedDays.flatMap((day) =>
        day.hotels.map((hotel) => [hotel.id, hotel] as const),
      ),
    );
    const savedItems = new Map(
      savedDays.flatMap((day) =>
        day.items.map((item) => [item.id, item] as const),
      ),
    );
    const attractions = new Map(
      config.attractions.map((item) => [item.id, item]),
    );
    for (const day of days) {
      const saved = savedDaysById.get(day.id);
      function check(
        cityId: string | null,
        ...retained: (string | null | undefined)[]
      ) {
        if (!cityId || allowed.has(cityId) || retained.includes(cityId)) return;
        const city = config.cities.find((item) => item.id === cityId);
        invalid(`请先将${city?.nameZh || '该城市'}加入询盘目的地`, {
          cityId,
          dayNumber: day.dayNumber,
        });
      }
      check(day.departCityId, saved?.departCityId);
      check(day.endCityId, saved?.endCityId);
      for (const cityId of day.viaCityIds ?? [])
        check(cityId, ...(saved?.viaCityIds ?? []));
      check(day.overnightCityId, saved?.overnightCityId, day.endCityId);
      const endpoints = [day.departCityId, day.endCityId];
      const savedStops =
        saved?.legs.flatMap((leg) => [leg.fromCityId, leg.toCityId]) ?? [];
      for (const leg of day.legs) {
        const retained = savedLegs.get(leg.id);
        check(
          leg.fromCityId,
          retained?.fromCityId,
          ...endpoints,
          ...savedStops,
        );
        check(leg.toCityId, retained?.toCityId, ...endpoints, ...savedStops);
      }
      for (const hotel of day.hotels) {
        check(
          hotel.cityId,
          savedHotels.get(hotel.id)?.cityId,
          day.overnightCityId,
          day.endCityId,
        );
      }
      const stops = [
        ...endpoints,
        ...(day.viaCityIds ?? []),
        ...day.legs.flatMap((leg) => [leg.fromCityId, leg.toCityId]),
      ];
      for (const item of day.items) {
        if (
          !item.attractionId ||
          savedItems.get(item.id)?.attractionId === item.attractionId
        )
          continue;
        check(attractions.get(item.attractionId)?.cityId ?? null, ...stops);
      }
    }
  }
  private async insertItinerary(
    manager: EntityManager,
    inquiryId: string,
    input: WebsiteItineraryInput,
    user: AuthenticatedUser,
    action: WebsiteLogAction,
    metadata: WebsiteLogMetadata = {},
  ) {
    const id = randomUUID(),
      code = await nextBusinessCode(manager, 'WIT');
    await manager.query(
      `INSERT INTO website_itineraries(id,inquiry_id,code,title,duration,start_date,pax,config_version,reorder_draft,business_unit,service_dates,hotel_pricing_mode,nightly_show_hotel_price)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,(SELECT business_unit FROM website_inquiries WHERE id=$2),$10,$11,$12)`,
      [
        id,
        inquiryId,
        code,
        input.title,
        input.duration,
        input.startDate,
        input.pax,
        input.configVersion,
        input.reorderDraft ? JSON.stringify(input.reorderDraft) : null,
        input.serviceDates ?? null,
        input.hotelPricingMode ?? 'tiered',
        input.nightlyShowHotelPrice ?? false,
      ],
    );
    await saveWebsiteDetails(
      manager,
      id,
      input.days,
      input.vehiclePrices,
      input.deletedDays,
      input.nightlyVehiclePrices,
    );
    await manager.query(
      "UPDATE website_inquiries SET status=CASE WHEN status='new' THEN 'planning' ELSE status END,version=version+1,updated_at=now() WHERE id=$1",
      [inquiryId],
    );
    const saved = await this.itinerary(id, user, manager);
    await this.log(
      manager,
      saved.inquiry,
      action,
      user,
      undefined,
      saved.itinerary,
      { metadata },
    );
    return this.itineraryResponse(
      saved.itinerary,
      saved.inquiry,
      user,
      manager,
    );
  }
  async assistantPreview(
    m: EntityManager,
    input: WebsiteItineraryInput,
    inquiry: WebsiteInquiryInput,
    user: AuthenticatedUser,
  ) {
    this.permission(user, 'website:itinerary:create');
    await this.inquiryDestinations(m, inquiry, 'website');
    return this.preparePlan(
      m,
      input,
      { ...inquiry, businessUnit: 'website' } as WebsiteInquiry,
      undefined,
      'assistant',
    );
  }
  async assistantResources(
    m: EntityManager,
    version: number,
    items: {
      group: string;
      action: 'create' | 'update';
      record: Record<string, unknown>;
      profile?: Record<string, unknown>;
    }[],
    user: AuthenticatedUser,
  ) {
    this.permission(user, 'website:config:update');
    this.websiteOnly(user, 'website');
    const { old, catalog } = await this.lockedConfig(m, 'website', version),
      next = structuredClone(old),
      updated = structuredClone(catalog);
    for (const { group: g, action, record, profile } of items) {
      if (typeof record.id !== 'string') reject('请指定资源 ID');
      if (Object.hasOwn(standalone, g)) {
        if (profile) reject('独立资料没有附加字段');
        editStandalone(updated, next, g, action, record.id, record);
        continue;
      }
      const group = this.configGroup(g);
      const value = plainToInstance(configRecordTypes[group], record);
      const errors = validateSync(value, {
        whitelist: true,
        forbidNonWhitelisted: true,
      });
      if (errors.length) throw createValidationException(errors);
      const rows: WebsiteConfigRecord[] = next[group],
        i = rows.findIndex((r) => r.id === value.id);
      if (action === 'create') {
        if (i !== -1 || rows.length >= configGroupLimits[group])
          reject('资源重复或数量已达上限');
        rows.push(value);
      } else {
        if (i < 0) reject('原资源不存在');
        rows[i] = value;
      }
      if (profile) editProfile(updated, group, value.id, profile);
    }
    for (const a of updated.attractions)
      if (
        a.referenceTicketId !==
        catalog.attractions.find((r) => r.id === a.id)?.referenceTicketId
      )
        reject('导入不能改选行程参考票种');
    const saved = await this.writeConfig(
      m,
      next,
      old,
      user,
      'website',
      updated,
      catalog,
    );
    // Compare after address and ticket projections. Rejecting here rolls back the whole batch.
    for (const { group, action, record } of items) {
      if (action !== 'update') continue;
      const key = group as keyof Catalog;
      const current = (config: WebsiteConfig, profiles: Catalog) => [
        Object.hasOwn(standalone, key)
          ? null
          : config[this.configGroup(key)].find((r) => r.id === record.id),
        profiles[key].find((r) => r.id === record.id),
      ];
      if (
        isDeepStrictEqual(
          JSON.parse(JSON.stringify(current(old, catalog))),
          JSON.parse(JSON.stringify(current(saved, updated))),
        )
      )
        reject('资源没有变化，请修改后再导入。保留原值请忽略该候选。');
    }
    return saved;
  }
  async createItinerary(
    inquiryId: string,
    input: WebsiteCreateItineraryDto,
    user: AuthenticatedUser,
    tx?: EntityManager,
  ) {
    this.permission(user, 'website:itinerary:create');
    const create = async (manager: EntityManager) => {
      const inquiry = await this.inquiry(inquiryId, user, manager, true);
      await this.mutable(inquiry, manager);
      this.version(inquiry.version, input.inquiryVersion);
      return this.insertItinerary(
        manager,
        inquiryId,
        await this.preparePlan(
          manager,
          input,
          inquiry,
          undefined,
          tx ? 'assistant' : 'draft',
        ),
        user,
        'itinerary_created',
      );
    };
    return tx ? create(tx) : this.db.transaction(create);
  }
  private async savePlan(
    manager: EntityManager,
    itinerary: WebsiteItinerary,
    input: WebsiteItineraryInput,
    user: AuthenticatedUser,
    action: WebsiteLogAction = 'itinerary_saved',
  ) {
    await manager.query(
      `UPDATE website_itineraries SET title=$2,duration=$3,start_date=$4,pax=$5,
      config_version=$6,reorder_draft=$7,service_dates=$8,hotel_pricing_mode=$9,nightly_show_hotel_price=$10,version=version+1,updated_at=now() WHERE id=$1`,
      [
        itinerary.id,
        input.title,
        input.duration,
        input.startDate,
        input.pax,
        input.configVersion,
        input.reorderDraft ? JSON.stringify(input.reorderDraft) : null,
        input.serviceDates ?? null,
        input.hotelPricingMode ?? 'tiered',
        input.nightlyShowHotelPrice ?? false,
      ],
    );
    await saveWebsiteDetails(
      manager,
      itinerary.id,
      input.days,
      input.vehiclePrices,
      input.deletedDays,
      input.nightlyVehiclePrices,
    );
    const saved = await this.itinerary(itinerary.id, user, manager);
    await this.log(
      manager,
      saved.inquiry,
      action,
      user,
      itinerary,
      saved.itinerary,
    );
    return this.itineraryResponse(
      saved.itinerary,
      saved.inquiry,
      user,
      manager,
    );
  }
  async saveItinerary(
    id: string,
    input: WebsiteUpdateItineraryDto,
    user: AuthenticatedUser,
  ) {
    this.permission(user, 'website:itinerary:update');
    return this.db.transaction(async (manager) => {
      const { inquiry, itinerary } = await this.itinerary(
        id,
        user,
        manager,
        true,
      );
      await this.mutable(inquiry, manager);
      this.draft(itinerary);
      this.version(itinerary.version, input.version, true);
      this.requireNightlyPricingFields(itinerary, input);
      const plan = await this.preparePlan(manager, input, inquiry, itinerary);
      if (
        itinerary.serviceDates &&
        !sameServiceDates(itinerary.serviceDates, plan.serviceDates)
      ) {
        const retained = new Set(
          [
            ...plan.days,
            ...(plan.deletedDays ?? []).map((entry) => entry.day),
          ].map((day) => day.id),
        );
        if (itinerary.days.some((day) => !retained.has(day.id)))
          invalid('改期移除的行程日须重新分配或放入回收站');
      }
      return this.savePlan(manager, itinerary, plan, user);
    });
  }
  async copyItinerary(id: string, version: number, user: AuthenticatedUser) {
    this.permission(user, 'website:itinerary:create');
    return this.db.transaction(async (manager) => {
      const { inquiry, itinerary } = await this.itinerary(
        id,
        user,
        manager,
        true,
      );
      await this.mutable(inquiry, manager);
      this.version(itinerary.version, version, true);
      const identifiers = new Map<string, string>();
      const remapId = (id: string) => {
        const guide = id.endsWith('-guide');
        const base = guide ? id.slice(0, -6) : id;
        if (!identifiers.has(base)) identifiers.set(base, randomUUID());
        return identifiers.get(base)! + (guide ? '-guide' : '');
      };
      const copyDay = (day: WebsiteDay): WebsiteDay => ({
        ...day,
        id: remapId(day.id),
        eventOrder: (day.eventOrder ?? []).map(remapId),
        items: day.items.map((item) => ({ ...item, id: remapId(item.id) })),
        legs: day.legs.map((item) => ({ ...item, id: remapId(item.id) })),
        hotels: day.hotels.map((item) => ({ ...item, id: remapId(item.id) })),
        meals: day.meals.map((item) => ({ ...item, id: remapId(item.id) })),
        services: day.services.map((item) => ({
          ...item,
          id: remapId(item.id),
        })),
      });
      const draft = itinerary.reorderDraft;
      const clone: WebsiteItineraryInput = {
        ...itinerary,
        days: itinerary.days.map(copyDay),
        deletedDays: (itinerary.deletedDays ?? []).map((entry) => ({
          ...entry,
          day: copyDay(entry.day),
        })),
        reorderDraft: draft
          ? {
              removedItemIds: (draft.removedItemIds ?? []).map(remapId),
              transportCopies: (draft.transportCopies ?? []).map((leg) => ({
                ...leg,
                id: remapId(leg.id),
              })),
              dayIds: draft.dayIds.map(remapId),
              addedDayIds: draft.addedDayIds.map(remapId),
              deletedDays: draft.deletedDays.map((entry) => ({
                ...entry,
                id: remapId(entry.id),
              })),
              placements: draft.placements.map((entry) => ({
                dayId: remapId(entry.dayId),
                itemIds: entry.itemIds.map((id) =>
                  id.endsWith('-no-stay')
                    ? `${remapId(id.slice(0, -8))}-no-stay`
                    : remapId(id),
                ),
              })),
              copies: draft.copies.map((entry) => ({
                ...entry,
                id: remapId(entry.id),
                sourceId: remapId(entry.sourceId),
                parentId: remapId(entry.parentId),
                dayId: remapId(entry.dayId),
              })),
              overnight: draft.overnight.map((entry) => ({
                ...entry,
                dayId: remapId(entry.dayId),
              })),
            }
          : null,
        vehiclePrices: itinerary.vehiclePrices.map((price) => ({ ...price })),
      };
      // Copy preserves the historical content/configuration; it does not reselect resources.
      return this.insertItinerary(
        manager,
        inquiry.id,
        clone,
        user,
        'itinerary_copied',
        {
          creationMode: 'copy',
          sourceId: itinerary.id,
          sourceCode: itinerary.code,
        },
      );
    });
  }
  async generate(
    id: string,
    version: number,
    skeletonId: string,
    user: AuthenticatedUser,
  ) {
    this.permission(user, 'website:itinerary:update');
    return this.db.transaction(async (manager) => {
      const { inquiry, itinerary } = await this.itinerary(
        id,
        user,
        manager,
        true,
      );
      await this.mutable(inquiry, manager);
      this.draft(itinerary);
      this.version(itinerary.version, version, true);
      const config = await this.config(manager, inquiry.businessUnit);
      if (config.version !== itinerary.configVersion)
        fail('CONFLICT', '生成前请明确保存当前配置版本', HttpStatus.CONFLICT, {
          currentConfigVersion: config.version,
        });
      const generated = generateWebsiteDraft(itinerary, config, skeletonId);
      return this.savePlan(
        manager,
        itinerary,
        await this.preparePlan(manager, generated, inquiry, itinerary),
        user,
        'itinerary_generated',
      );
    });
  }
  async guideLanguages(query: PaginationQueryDto, user: AuthenticatedUser) {
    this.permission(user, 'website:itinerary:list');
    if (!['headquarters', 'linxi', 'website'].includes(user.scope))
      fail('AUTH_FORBIDDEN', '无独立站访问权限', HttpStatus.FORBIDDEN);
    const params = [`%${(query.keyword ?? '').trim()}%`];
    const source = `FROM system_business_dictionary_items i
      JOIN system_business_dictionary_types t ON t.id=i.type_id AND t.deleted_at IS NULL
      WHERE t.code='guide-language' AND i.status='enabled' AND i.deleted_at IS NULL
      AND (i.name ILIKE $1 OR i.english_name ILIKE $1 OR i.code ILIKE $1)`;
    const count = await this.db.query<{ total: string }[]>(
      `SELECT count(*) AS total ${source}`,
      params,
    );
    const list = await this.db.query<
      { id: string; name: string; englishName: string }[]
    >(
      `SELECT i.name AS id,i.name,i.english_name AS "englishName" ${source} ORDER BY i.created_at,i.id LIMIT $2 OFFSET $3`,
      [...params, query.pageSize, (query.page - 1) * query.pageSize],
    );
    return {
      list,
      total: Number(count[0]?.total ?? 0),
      page: query.page,
      pageSize: query.pageSize,
    };
  }
  async validateItinerary(
    id: string,
    input: WebsiteUpdateItineraryDto,
    user: AuthenticatedUser,
  ) {
    this.permission(user, 'website:itinerary:update');
    const { inquiry, itinerary } = await this.itinerary(id, user);
    await this.mutable(inquiry, this.db.manager);
    this.draft(itinerary);
    this.version(itinerary.version, input.version, true);
    this.requireNightlyPricingFields(itinerary, input);
    const options = websiteQuotationOptions(input.days);
    return this.previewData(
      this.db.manager,
      inquiry,
      {
        ...itinerary,
        ...input,
        vehiclePrices: input.vehiclePrices.map((price) => ({
          ...price,
          includesDriver: options.includesDriver,
          includesGuide: options.includesGuide,
        })),
      },
      { savedItinerary: itinerary },
    );
  }
  private async previewData(
    manager: EntityManager,
    inquiry: WebsiteInquiry,
    itinerary: WebsiteItinerary,
    {
      savedItinerary = itinerary,
      includeNoShopping = true,
    }: {
      savedItinerary?: WebsiteItinerary;
      includeNoShopping?: boolean;
    } = {},
  ) {
    const config = await this.config(
      manager,
      inquiry.businessUnit,
      itinerary.configVersion,
    );
    const normalized = await this.preparePlan(
      manager,
      { ...itinerary, deletedDays: [] },
      inquiry,
      savedItinerary,
    );
    const options = websiteQuotationOptions(normalized.days);
    itinerary = {
      ...itinerary,
      ...normalized,
      vehiclePrices: normalized.vehiclePrices.map((price) => ({
        ...price,
        includesDriver: options.includesDriver,
        includesGuide: options.includesGuide,
      })),
    };
    const labels = await manager.query<
      { type: string; code: string; name: string; englishName: string }[]
    >(
      `SELECT t.code AS type,i.code,i.name,i.english_name AS "englishName"
       FROM system_business_dictionary_items i
       JOIN system_business_dictionary_types t ON t.id=i.type_id AND t.deleted_at IS NULL
       WHERE t.code IN ('guide-language','vehicle-type') AND i.deleted_at IS NULL`,
    );
    const result = buildWebsitePreview(
      inquiry,
      itinerary,
      config,
      {
        languages: labels.filter((item) => item.type === 'guide-language'),
        vehicles: labels.filter((item) => item.type === 'vehicle-type'),
      },
      includeNoShopping,
    );
    if (itinerary.reorderDraft)
      result.issues.push({
        code: 'REORDER_PENDING',
        severity: 'ERROR',
        message: '请先应用已暂存的顺序调整',
        target: { kind: 'reorder' },
      });
    itinerary = {
      ...itinerary,
      days: quotedHotelDays(itinerary.days, itinerary.hotelPricingMode),
    };
    try {
      await this.preparePlan(
        manager,
        { ...normalized, days: itinerary.days },
        inquiry,
        itinerary,
        'quotation',
      );
    } catch (cause) {
      if (
        !(cause instanceof BusinessException) ||
        cause.code !== 'ITINERARY_INVALID'
      )
        throw cause;
      result.issues.push({
        code: cause.code,
        severity: 'ERROR',
        message: cause.message,
      });
    }
    const current = await this.config(manager, inquiry.businessUnit);
    if (current.version !== itinerary.configVersion)
      result.issues.push({
        code: 'CONFIG_VERSION_OUTDATED',
        severity: 'ERROR',
        message: '配置版本已更新，请明确选择当前配置版本并保存行程',
      });
    const cityIds = referencedCityIds(itinerary.days);
    const attractionIds = new Set(
      itinerary.days.flatMap((d) =>
        d.items.flatMap((i) => (i.attractionId ? [i.attractionId] : [])),
      ),
    );
    const routeIds = new Set(
      itinerary.days.flatMap((d) =>
        d.legs.flatMap((l) => (l.routeId ? [l.routeId] : [])),
      ),
    );
    for (const [rows, ids] of [
      [config.cities, cityIds],
      [config.attractions, attractionIds],
      [config.routes, routeIds],
    ] as const) {
      for (const id of ids)
        if (!rows.some((row) => row.id === id && row.status === 'enabled'))
          result.issues.push({
            code: 'CONFIG_NOT_READY',
            severity: 'ERROR',
            message: `引用的配置未启用：${id}`,
          });
    }
    const restaurantIds = [
      ...new Set(
        itinerary.days.flatMap((day) =>
          day.meals.flatMap((meal) =>
            meal.resourceId ? [meal.resourceId] : [],
          ),
        ),
      ),
    ];
    if (restaurantIds.length) {
      const restaurants = await manager.query<
        { id: string; city: string | null }[]
      >(
        'SELECT id,city FROM resource_restaurants WHERE id=ANY($1::uuid[]) AND deleted_at IS NULL',
        [restaurantIds],
      );
      const linkedCities = await manager.query<{ id: string; name: string }[]>(
        'SELECT id,name FROM resource_cities WHERE id=ANY($1::uuid[]) AND deleted_at IS NULL',
        [
          config.cities.flatMap((city) =>
            city.resourceId ? [city.resourceId] : [],
          ),
        ],
      );
      for (const day of itinerary.days) {
        const allowed = new Set([
          day.departCityId,
          day.endCityId,
          ...day.legs.flatMap((leg) => [leg.fromCityId, leg.toCityId]),
        ]);
        const names = config.cities
          .filter((city) => allowed.has(city.id))
          .map(
            (city) =>
              linkedCities.find((link) => link.id === city.resourceId)?.name,
          );
        for (const meal of day.meals) {
          const restaurant = restaurants.find(
            (record) => record.id === meal.resourceId,
          );
          if (
            restaurant?.city &&
            names.length &&
            names.every(Boolean) &&
            !names.includes(restaurant.city)
          )
            result.issues.push({
              code: 'VAL-E03',
              severity: 'ERROR',
              dayNumber: day.dayNumber,
              message: `餐厅不在当天行程城市：${meal.restaurantZh || meal.restaurantEn}`,
              target: { kind: 'event', id: meal.id },
            });
          else if (
            restaurant?.city &&
            !names.includes(restaurant.city) &&
            names.some((name) => !name)
          )
            result.issues.push({
              code: 'VAL-W04',
              severity: 'WARNING',
              dayNumber: day.dayNumber,
              message: '城市未关联公共城市，请核对餐厅所在城市',
            });
        }
      }
    }
    result.issues.push(
      ...(await this.resourceIssues(
        manager,
        this.planReferences(itinerary, config),
      )),
    );
    return result;
  }
  private async frozen(
    manager: EntityManager,
    id: string,
  ): Promise<WebsiteQuotation | null> {
    const rows = await manager.query<{ snapshot: WebsiteQuotation }[]>(
      'SELECT snapshot FROM website_quotations WHERE itinerary_id=$1',
      [id],
    );
    return rows[0]?.snapshot ?? null;
  }
  async reviewSource(
    id: string,
    user: AuthenticatedUser,
    manager: EntityManager,
    lock: boolean,
    includeNoShopping = true,
  ) {
    const { inquiry, itinerary } = await this.itinerary(
      id,
      user,
      manager,
      lock,
    );
    if (inquiry.businessUnit !== 'website')
      fail('NOT_FOUND', '独立站行程不存在', 404);
    if (lock)
      await manager.query(
        "SELECT id FROM website_config_current WHERE business_unit='website' FOR SHARE",
      );
    const preview =
      itinerary.status === 'draft'
        ? await this.previewData(manager, inquiry, itinerary, {
            includeNoShopping,
          })
        : await this.frozen(manager, id);
    const config = await this.config(
      manager,
      'website',
      itinerary.configVersion,
    );
    return { inquiry, itinerary, preview, config };
  }
  async preview(id: string, user: AuthenticatedUser, includeNoShopping = true) {
    const { inquiry, itinerary } = await this.itinerary(id, user);
    if (itinerary.status === 'quoted') {
      const frozen = await this.frozen(this.db.manager, id);
      if (!frozen)
        fail('PDF_NOT_READY', '已确认报价不存在', HttpStatus.CONFLICT);
      return frozen;
    }
    return this.previewData(this.db.manager, inquiry, itinerary, {
      includeNoShopping,
    });
  }
  async confirm(
    id: string,
    input: WebsiteConfirmDto,
    user: AuthenticatedUser,
  ): Promise<WebsiteQuotation> {
    this.permission(user, 'website:itinerary:confirm');
    return this.db.transaction(async (manager) => {
      const { inquiry, itinerary } = await this.itinerary(
        id,
        user,
        manager,
        true,
      );
      const existing = await this.frozen(manager, id);
      if (existing) return existing;
      await this.mutable(inquiry, manager);
      this.draft(itinerary);
      this.version(itinerary.version, input.version, true);
      this.version(inquiry.version, input.inquiryVersion);
      await manager.query(
        'SELECT id FROM website_config_current WHERE business_unit=$1 FOR SHARE',
        [inquiry.businessUnit],
      );
      const current = await this.config(manager, inquiry.businessUnit);
      if (current.version !== itinerary.configVersion)
        fail(
          'CONFLICT',
          '配置已更新，请明确保存当前配置版本后再确认',
          HttpStatus.CONFLICT,
          { currentConfigVersion: current.version },
        );
      const preview = await this.previewData(manager, inquiry, itinerary, {
        includeNoShopping: input.includeNoShopping,
      });
      const errors = preview.issues.filter((i) => i.severity === 'ERROR');
      if (errors.length)
        fail('PDF_NOT_READY', '正式报价校验未通过', HttpStatus.BAD_REQUEST, {
          issues: preview.issues,
        });
      const warnings = [
        ...new Set(
          preview.issues
            .filter((i) => i.severity === 'WARNING')
            .map((i) => i.code),
        ),
      ].sort();
      const acknowledged = [...input.acknowledgedWarnings].sort();
      if (JSON.stringify(warnings) !== JSON.stringify(acknowledged))
        fail(
          'PDF_NOT_READY',
          '请确认当前版本的全部警告',
          HttpStatus.BAD_REQUEST,
          { issues: preview.issues },
        );
      const quotation: WebsiteQuotation = {
        ...preview,
        id: randomUUID(),
        code: await nextBusinessCode(manager, 'WQT'),
        confirmedAt: new Date().toISOString(),
        confirmedBy: user.nickname,
        acknowledgedWarnings: acknowledged,
      };
      await manager.query(
        'INSERT INTO website_quotations(id,itinerary_id,code,snapshot,confirmed_at,confirmed_by) VALUES($1,$2,$3,$4::jsonb,$5,$6)',
        [
          quotation.id,
          id,
          quotation.code,
          JSON.stringify(quotation),
          quotation.confirmedAt,
          user.id,
        ],
      );
      await manager.query(
        "UPDATE website_itineraries SET status='quoted',version=version+1,updated_at=now() WHERE id=$1",
        [id],
      );
      await manager.query(
        "UPDATE website_inquiries SET status='quoted',version=version+1,updated_at=now() WHERE id=$1",
        [inquiry.id],
      );
      await this.log(
        manager,
        inquiry,
        'quotation_confirmed',
        user,
        itinerary,
        { ...itinerary, status: 'quoted' },
        { detail: quotation.code, metadata: { quotationCode: quotation.code } },
      );
      return quotation;
    });
  }
  async recordDownload(id: string, user: AuthenticatedUser) {
    this.permission(user, 'website:itinerary:download');
    await this.itinerary(id, user);
    const rows = await this.db.query<{ firstDownloadedAt: string }[]>(
      `WITH updated AS (UPDATE website_quotations SET first_downloaded_at = COALESCE(first_downloaded_at, now()),
       first_downloaded_by = COALESCE(first_downloaded_by, $2)
       WHERE itinerary_id = $1 RETURNING first_downloaded_at AS "firstDownloadedAt") SELECT * FROM updated`,
      [id, user.id],
    );
    if (!rows[0])
      fail('PDF_NOT_READY', '该行程尚未确认报价', HttpStatus.CONFLICT);
    return rows[0];
  }
  async quotation(id: string, user: AuthenticatedUser) {
    this.permission(user, 'website:itinerary:download');
    await this.itinerary(id, user);
    const result = await this.frozen(this.db.manager, id);
    if (!result)
      fail('PDF_NOT_READY', '该行程尚未确认报价', HttpStatus.CONFLICT);
    return result;
  }
  async resource(kind: string, id: string, user: AuthenticatedUser) {
    this.permission(user, 'website:config:list');
    if (!Object.hasOwn(resourceTables, kind))
      fail('BAD_REQUEST', '不支持的资源类型', HttpStatus.BAD_REQUEST);
    const resourceKind = kind as ResourceKind;
    const extra =
      resourceKind === 'attraction'
        ? ',area AS city,address'
        : resourceKind === 'hotel' || resourceKind === 'restaurant'
          ? resourceKind === 'hotel'
            ? ',city,address'
            : ',city'
          : resourceKind === 'transport'
            ? ',seats'
            : '';
    // Historical references may be disabled; this read does not authorize selection.
    const rows = await this.db.manager.query<ResourceDetail[]>(
      `SELECT id,name,status${extra} FROM ${resourceTables[resourceKind]} WHERE id=$1 AND deleted_at IS NULL`,
      [id],
    );
    if (!rows[0]) fail('NOT_FOUND', '公共资源不存在', HttpStatus.NOT_FOUND);
    return rows[0];
  }
  async resources(
    kind: string,
    query: WebsiteResourceQuery,
    user: AuthenticatedUser,
  ) {
    this.permission(user, 'website:config:list');
    if (!Object.hasOwn(resourceTables, kind))
      fail('BAD_REQUEST', '不支持的资源类型', HttpStatus.BAD_REQUEST);
    const resourceKind = kind as ResourceKind;
    const table = resourceTables[resourceKind];
    const cityColumn =
      resourceKind === 'attraction'
        ? 'area'
        : ['hotel', 'restaurant'].includes(resourceKind)
          ? 'city'
          : '';
    const extra =
      resourceKind === 'transport'
        ? ',seats'
        : cityColumn
          ? `,${cityColumn} AS city${resourceKind === 'restaurant' ? '' : ',address'}`
          : '';
    const params: unknown[] = [];
    let where = ` WHERE deleted_at IS NULL AND status='enabled'`;
    if (query.keyword) {
      params.push(`%${query.keyword}%`);
      where += ` AND (name ILIKE $${params.length} OR code ILIKE $${params.length})`;
    }
    const city = query.city?.trim();
    if (city) {
      if (!cityColumn)
        fail('BAD_REQUEST', '该资源类型不支持城市筛选', HttpStatus.BAD_REQUEST);
      params.push(city);
      where += ` AND ${cityColumn} = $${params.length}`;
    }
    const count = await this.db.manager.query<{ total: string }[]>(
      `SELECT count(*)::text AS total FROM ${table}${where}`,
      params,
    );
    const list = await this.db.manager.query<ResourceOption[]>(
      `SELECT id,name${extra} FROM ${table}${where} ORDER BY name,id
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, query.pageSize, (query.page - 1) * query.pageSize],
    );
    return {
      list,
      total: Number(count[0].total),
      page: query.page,
      pageSize: query.pageSize,
    };
  }
}
