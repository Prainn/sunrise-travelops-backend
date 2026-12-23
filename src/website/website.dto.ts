import { Transform, Type } from 'class-transformer';
import { ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
  IsDefined,
  IsIn,
  IsInt,
  IsOptional,
  IsObject,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { WEBSITE_LOG_ACTIONS, type WebsiteLogAction } from './website.types';
import type {
  WebsiteReorderDraft,
  WebsiteBusinessUnit,
  FeeState,
  TransportMode,
  ConfigStatus,
  WebsiteInquiryInput,
  WebsiteItineraryInput,
  WebsiteConfig,
  WebsiteDay,
  WebsiteItem,
  WebsiteLeg,
  WebsiteHotelStay,
  WebsiteMeal,
  WebsiteService,
  WebsiteVehiclePriceInput,
  WebsiteHotelTier,
  WebsiteCity,
  WebsiteAttraction,
  WebsiteConfigHotel,
  WebsiteRoute,
  WebsitePattern,
  WebsiteSkeleton,
  WebsiteTemplate,
} from './website.types';

const fees: FeeState[] = [
  'INCLUDED',
  'EXCLUDED',
  'OPTIONAL',
  'RECOMMENDED',
  'SELF_PAY',
  'UNKNOWN',
];
const modes: TransportMode[] = ['hsr', 'private_vehicle', 'flight', 'other'];
const statuses = ['new', 'planning', 'quoted', 'lost', 'archived'] as const;
const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class WebsiteVersionDto {
  @IsInt() @Min(1) version: number;
}
class WebsiteServiceDatesDto {
  @ApiPropertyOptional({
    type: [String],
    nullable: true,
    description: '独立站自选服务日。null 表示连续日期，已选日期以升序返回。',
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(365)
  @ArrayUnique()
  @IsDateString({ strict: true }, { each: true })
  @Matches(/^(?!0000)\d{4}-\d{2}-\d{2}$/, { each: true })
  serviceDates?: string[] | null;
}
export class WebsiteInquiryDto
  extends WebsiteServiceDatesDto
  implements WebsiteInquiryInput
{
  @IsUUID() countryItemId: string;
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  customerName: string;
  @ValidateIf(
    (o: WebsiteServiceDatesDto, value) =>
      !Array.isArray(o.serviceDates) || value !== undefined,
  )
  @IsInt()
  @Min(1)
  @Max(365)
  plannedDays: number;
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(200000)
  requirements: string;
  @IsOptional() @IsUUID() ownerId?: string;
  @ApiPropertyOptional({
    description: '联系方式：自由文本，不校验电话或邮箱格式',
    default: '',
    maxLength: 500,
  })
  @IsString()
  @MaxLength(500)
  contactInfo = '';
  @ApiPropertyOptional({
    description: '收到时间（北京时间），YYYY-MM-DD HH:mm',
    type: String,
    nullable: true,
    default: null,
  })
  @IsDefined()
  @ValidateIf((o: WebsiteInquiryDto) => o.receivedAt !== null)
  @IsDateString({ strict: true })
  @Matches(/^[1-9]\d{3}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d$/)
  receivedAt: string | null = null;
  @ApiPropertyOptional({
    description: '联系渠道，手填',
    default: '',
    maxLength: 100,
  })
  @IsString()
  @MaxLength(100)
  contactChannel = '';
  @ApiPropertyOptional({
    description: 'WhatsApp来源编号，手填，不关联来源表',
    default: '',
    maxLength: 200,
  })
  @IsString()
  @MaxLength(200)
  whatsappSourceId = '';
  @ApiPropertyOptional({
    description: '外部网站询盘编号，手填',
    default: '',
    maxLength: 200,
  })
  @IsString()
  @MaxLength(200)
  websiteInquiryNo = '';
  @ApiPropertyOptional({
    description: '首次进入网站的页面，手填',
    default: '',
    maxLength: 2048,
  })
  @IsString()
  @MaxLength(2048)
  landingPage = '';
  @ApiPropertyOptional({
    description: '获客来源，手填',
    default: '',
    maxLength: 2048,
  })
  @IsString()
  @MaxLength(2048)
  acquisitionSource = '';
  @IsDefined()
  @ValidateIf((o: WebsiteInquiryDto) => o.startDate !== null)
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @MaxLength(10)
  startDate: string | null = null;
  @IsDefined()
  @ValidateIf((o: WebsiteInquiryDto) => o.pax !== null)
  @IsInt()
  @Min(1)
  @Max(10000)
  pax: number | null = null;
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(365)
  @IsUUID(undefined, { each: true })
  destinations: string[] = [];
  @IsString() @MaxLength(20000) internalRemark = '';
  @IsOptional() @IsIn(statuses) status?: WebsiteInquiryInput['status'];
  @IsString() @MaxLength(2000) lostReason = '';
}
export class WebsiteCreateInquiryDto extends WebsiteInquiryDto {
  @IsOptional() @IsIn(['linxi', 'website']) businessUnit?: WebsiteBusinessUnit;
}
export class WebsiteUpdateInquiryDto extends WebsiteInquiryDto {
  @IsInt() @Min(1) version: number;
}
export class WebsiteTransferDto extends WebsiteVersionDto {
  @IsUUID() ownerId: string;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(2000) reason: string;
}
export class WebsiteInquiryQuery extends PaginationQueryDto {
  @IsOptional() @IsIn(['linxi', 'website']) businessUnit?: WebsiteBusinessUnit;
  @IsOptional() @IsString() @MaxLength(100) keyword: string | undefined =
    undefined;
  @IsOptional() @IsIn(statuses) status?: WebsiteInquiryInput['status'];
  @IsOptional() @IsUUID() ownerId?: string;
}
export class WebsiteLogQuery extends OmitType(PaginationQueryDto, [
  'keyword',
] as const) {
  @ApiPropertyOptional({ enum: ['linxi', 'website'] })
  @IsOptional()
  @IsIn(['linxi', 'website'])
  businessUnit?: WebsiteBusinessUnit;
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  inquiryId?: string;
  @ApiPropertyOptional({
    maxLength: 100,
    description: '系统询盘编号，忽略大小写的包含匹配',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  inquiryCode?: string;
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  operatorId?: string;
  @ApiPropertyOptional({ enum: WEBSITE_LOG_ACTIONS })
  @IsOptional()
  @IsIn(WEBSITE_LOG_ACTIONS)
  action?: WebsiteLogAction;
  @ApiPropertyOptional({
    format: 'date',
    description: '北京时间起始日（包含）',
  })
  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(/^[1-9]\d{3}-\d{2}-\d{2}$/)
  from?: string;
  @ApiPropertyOptional({
    format: 'date',
    description: '北京时间结束日（包含）',
  })
  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(/^[1-9]\d{3}-\d{2}-\d{2}$/)
  to?: string;
}
export class WebsiteResourceQuery extends PaginationQueryDto {
  @IsOptional() @IsString() @MaxLength(100) keyword: string | undefined =
    undefined;
  @ApiPropertyOptional({
    description:
      '公共城市名称（非城市ID），去首尾空白后精确筛选 hotel/restaurant/attraction；空白或省略不筛选，city/transport 不接受非空值',
    maxLength: 100,
    example: '昆明',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  city?: string;
}
export class WebsiteBusinessQuery {
  @IsOptional() @IsIn(['linxi', 'website']) businessUnit?: WebsiteBusinessUnit;
}
export class WebsiteConfigQuery extends WebsiteBusinessQuery {
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) version?: number;
}
export class WebsiteConfigListQuery extends PaginationQueryDto {
  @IsOptional() @IsIn(['linxi', 'website']) businessUnit?: WebsiteBusinessUnit;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) version?: number;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(100) keyword:
    string | undefined = undefined;
  @IsOptional() @IsUUID() cityId?: string;
  @IsOptional() @IsUUID() fromCityId?: string;
  @IsOptional() @IsUUID() toCityId?: string;
  @IsOptional() @IsIn(['hsr', 'private_vehicle', 'flight', 'other']) mode?:
    'hsr' | 'private_vehicle' | 'flight' | 'other';
  @IsOptional() @IsUUID() excludeId?: string;
  @IsOptional() @IsIn(['enabled', 'disabled']) status?: ConfigStatus;
}
export class WebsiteConfigVersionDto {
  @IsInt() @Min(0) version: number;
}
export class WebsiteConfigRecordDto extends WebsiteConfigVersionDto {
  @IsObject() record: Record<string, unknown>;
  @ApiPropertyOptional({
    description:
      '独立站城市、酒店、景点或标准段的完整补充资料，含同一 id。省略保留。',
  })
  @ValidateIf((_: unknown, v: unknown) => v !== undefined)
  @IsObject()
  profile?: Record<string, unknown>;
}
export class WebsiteItemDto implements WebsiteItem {
  @IsUUID() id: string;
  @IsDefined()
  @ValidateIf((o: WebsiteItemDto) => o.attractionId !== null)
  @IsUUID()
  attractionId: string | null;
  @IsString() @MaxLength(150) nameZh: string;
  @IsString() @MaxLength(150) nameEn: string;
  @IsString() @MaxLength(2000) descriptionZh: string;
  @IsString() @MaxLength(2000) descriptionEn: string;
  @IsBoolean() appears: boolean;
  @IsIn(fees) feeState: FeeState;
}
export class WebsiteLegDto implements WebsiteLeg {
  @ApiPropertyOptional({ default: false })
  @IsBoolean()
  isAirportPickup?: boolean = false;
  @ApiPropertyOptional({ default: false })
  @IsBoolean()
  isAirportDropoff?: boolean = false;
  @ApiPropertyOptional({ nullable: true, maxLength: 100 })
  @Transform(trim)
  @ValidateIf((o: WebsiteLegDto) => o.vehicleType !== null)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  vehicleType: string | null = null;
  @ApiPropertyOptional({
    nullable: true,
    description: '公里；未知留空，非负，最多两位小数',
  })
  @ValidateIf((o: WebsiteLegDto) => o.distanceKm !== null)
  @IsString()
  @Matches(/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/)
  distanceKm: string | null = null;
  @ApiPropertyOptional({ nullable: true, minimum: 1, maximum: 525600 })
  @ValidateIf((o: WebsiteLegDto) => o.durationMinutes !== null)
  @IsInt()
  @Min(1)
  @Max(525600)
  durationMinutes: number | null = null;
  @ApiPropertyOptional({ default: false })
  @IsBoolean()
  showInMileage = false;

  @IsUUID() id: string;
  @IsDefined()
  @ValidateIf((o: WebsiteLegDto) => o.routeId !== null)
  @IsUUID()
  routeId: string | null;
  @IsUUID() fromCityId: string;
  @IsUUID() toCityId: string;
  @IsIn(modes) mode: TransportMode;
  @IsString() @MaxLength(150) nameZh: string;
  @IsString() @MaxLength(150) nameEn: string;
  @IsIn(fees) feeState: FeeState;
}
export class WebsiteHotelDto implements WebsiteHotelStay {
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  nightlyOnly?: boolean;
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  nightlySelected?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(10000) nightlyRooms?: number | null;
  @IsOptional()
  @IsString()
  @Matches(/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/)
  nightlyRate?: string | null;
  @IsUUID() id: string;
  @IsIn(['A', 'B', 'C', 'D']) tier: 'A' | 'B' | 'C' | 'D';
  @IsUUID() cityId: string;
  @IsDefined()
  @ValidateIf((o: WebsiteHotelDto) => o.configHotelId !== null)
  @IsUUID()
  configHotelId: string | null;
  @IsDefined()
  @ValidateIf((o: WebsiteHotelDto) => o.resourceId !== null)
  @IsUUID()
  resourceId: string | null;
  @IsString() @MaxLength(150) nameZh: string;
  @IsString() @MaxLength(150) nameEn: string;
  @IsString() @MaxLength(200) roomType: string;
  @IsBoolean() breakfastIncluded: boolean;
}
export class WebsiteMealDto implements WebsiteMeal {
  @IsUUID() id: string;
  @IsIn(['breakfast', 'lunch', 'dinner']) slot:
    'breakfast' | 'lunch' | 'dinner';
  @IsDefined()
  @ValidateIf((o: WebsiteMealDto) => o.resourceId !== null)
  @IsUUID()
  resourceId: string | null;
  @IsString() @MaxLength(150) restaurantZh: string;
  @IsString() @MaxLength(150) restaurantEn: string;
  @IsIn(fees) feeState: FeeState;
}
export class WebsiteServiceDto implements WebsiteService {
  @IsUUID() id: string;
  @IsString() @MaxLength(150) nameZh: string;
  @IsString() @MaxLength(150) nameEn: string;
  @IsBoolean() appears: boolean;
  @IsIn(fees) feeState: FeeState;
}
export class WebsiteDayDto implements WebsiteDay {
  @ApiPropertyOptional({
    description: '独立站行程日内部备注，空字符串清除',
    maxLength: 200,
  })
  @ValidateIf((_, value: unknown) => value !== undefined)
  @Transform(trim)
  @IsString()
  @MaxLength(200)
  internalRemark?: string;
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  @MaxLength(50, { each: true })
  eventOrder: string[] = [];
  @IsUUID() id: string;
  @IsInt() @Min(1) @Max(365) dayNumber: number;
  @ValidateIf((o: WebsiteDayDto) => o.departCityId !== '')
  @IsString()
  @IsUUID()
  departCityId: string;
  @ValidateIf((o: WebsiteDayDto) => o.endCityId !== '')
  @IsString()
  @IsUUID()
  endCityId: string;
  @ApiPropertyOptional({
    description: '独立站当日途经城市，按到访顺序选择，空数组清除',
    type: [String],
    maxItems: 365,
    uniqueItems: true,
  })
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(365)
  @IsUUID('all', { each: true })
  viaCityIds?: string[];
  @IsDefined()
  @ValidateIf((o: WebsiteDayDto) => o.overnightCityId !== null)
  @IsUUID()
  overnightCityId: string | null;
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => WebsiteItemDto)
  items: WebsiteItemDto[];
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => WebsiteLegDto)
  legs: WebsiteLegDto[];
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => WebsiteHotelDto)
  hotels: WebsiteHotelDto[];
  @IsArray()
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => WebsiteMealDto)
  meals: WebsiteMealDto[];
  @IsString() @MaxLength(100) guideLanguage: string;
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => WebsiteServiceDto)
  services: WebsiteServiceDto[];
}
export class WebsitePriceComponentDto {
  @IsIn(['hotel', 'guide', 'vehicle', 'attraction', 'meal'])
  category: 'hotel' | 'guide' | 'vehicle' | 'attraction' | 'meal';
  @IsDefined()
  @ValidateIf((o: WebsitePriceComponentDto) => o.unitPrice !== null)
  @IsString()
  @Matches(/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/)
  unitPrice: string | null;
  @IsBoolean() showInPdf: boolean;
}
export class WebsiteVehiclePriceDto implements WebsiteVehiclePriceInput {
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => WebsitePriceComponentDto)
  priceComponents: WebsitePriceComponentDto[] = [];
  @IsDefined()
  @ValidateIf((o: WebsiteVehiclePriceDto) => o.hotelTier !== null)
  @IsIn(['A', 'B', 'C', 'D'])
  hotelTier: WebsiteHotelTier | null;
  @IsDefined()
  @Transform(trim)
  @ValidateIf((o: WebsiteVehiclePriceDto) => o.vehicleType !== null)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  vehicleType: string | null;
  @IsDefined()
  @ValidateIf((o: WebsiteVehiclePriceDto) => o.unitPrice !== null)
  @IsString()
  @Matches(/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/)
  unitPrice: string | null;
}
class DeletedWebsiteDayContentDto extends OmitType(WebsiteDayDto, [
  'departCityId',
  'endCityId',
] as const) {
  @ValidateIf((o: DeletedWebsiteDayContentDto) => o.departCityId !== '')
  @IsUUID()
  departCityId: string;
  @ValidateIf((o: DeletedWebsiteDayContentDto) => o.endCityId !== '')
  @IsUUID()
  endCityId: string;
}
class DeletedWebsiteDayDto {
  @IsDefined()
  @ValidateNested()
  @Type(() => DeletedWebsiteDayContentDto)
  day: DeletedWebsiteDayContentDto;
  @IsDefined()
  @ValidateIf((o: DeletedWebsiteDayDto) => o.originalDate !== null)
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  originalDate: string | null;
}
class WebsiteBoardPlacementDto {
  @IsUUID() dayId: string;
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(2000)
  @IsString({ each: true })
  @MaxLength(50, { each: true })
  itemIds: string[];
}
class WebsiteBoardCopyDto {
  @IsUUID() id: string;
  @IsString() @MaxLength(50) sourceId: string;
  @IsString() @MaxLength(50) parentId: string;
  @IsUUID() dayId: string;
  @IsBoolean() placed: boolean;
}
class WebsiteBoardOvernightDto {
  @IsUUID() dayId: string;
  @IsUUID() cityId: string;
}
class WebsiteBoardDeletedDto {
  @IsUUID() id: string;
  @IsInt() @Min(1) @Max(365) dayNumber: number;
  @IsDefined()
  @ValidateIf((o: WebsiteBoardDeletedDto) => o.date !== null)
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date: string | null;
}
class WebsiteReorderDraftDto implements WebsiteReorderDraft {
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(10000)
  @IsString({ each: true })
  @MaxLength(50, { each: true })
  removedItemIds: string[] = [];
  @IsArray()
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => WebsiteLegDto)
  transportCopies: WebsiteLegDto[] = [];
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(365)
  @IsUUID(undefined, { each: true })
  dayIds: string[];
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(365)
  @IsUUID(undefined, { each: true })
  addedDayIds: string[];
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => WebsiteBoardDeletedDto)
  deletedDays: WebsiteBoardDeletedDto[];
  @IsArray()
  @ArrayMaxSize(1365)
  @ValidateNested({ each: true })
  @Type(() => WebsiteBoardPlacementDto)
  placements: WebsiteBoardPlacementDto[];
  @IsArray()
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => WebsiteBoardCopyDto)
  copies: WebsiteBoardCopyDto[];
  @IsArray()
  @ArrayMaxSize(1365)
  @ValidateNested({ each: true })
  @Type(() => WebsiteBoardOvernightDto)
  overnight: WebsiteBoardOvernightDto[];
}
export class WebsiteItineraryDto
  extends WebsiteServiceDatesDto
  implements WebsiteItineraryInput
{
  @IsOptional()
  @ValidateNested()
  @Type(() => WebsiteReorderDraftDto)
  reorderDraft: WebsiteReorderDraftDto | null = null;
  @Transform(trim) @IsString() @MaxLength(150) title: string;
  @ValidateIf(
    (o: WebsiteServiceDatesDto, value) =>
      !Array.isArray(o.serviceDates) || value !== undefined,
  )
  @IsInt()
  @Min(1)
  @Max(365)
  duration: number;
  @IsDefined()
  @ValidateIf((o: WebsiteItineraryDto) => o.startDate !== null)
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @MaxLength(10)
  startDate: string | null = null;
  @IsDefined()
  @ValidateIf((o: WebsiteItineraryDto) => o.pax !== null)
  @IsInt()
  @Min(1)
  @Max(10000)
  pax: number | null = null;
  @IsInt() @Min(0) configVersion: number;
  @IsArray()
  @ArrayMaxSize(365)
  @ValidateNested({ each: true })
  @Type(() => WebsiteDayDto)
  days: WebsiteDayDto[] = [];
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DeletedWebsiteDayDto)
  deletedDays?: DeletedWebsiteDayDto[] = [];
  @IsArray()
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => WebsiteVehiclePriceDto)
  vehiclePrices: WebsiteVehiclePriceDto[] = [];
  @ValidateIf((o: WebsiteItineraryDto) => o.hotelPricingMode !== undefined)
  @IsIn(['tiered', 'nightly'])
  hotelPricingMode?: 'tiered' | 'nightly';
  @ValidateIf((o: WebsiteItineraryDto) => o.nightlyShowHotelPrice !== undefined)
  @IsBoolean()
  nightlyShowHotelPrice?: boolean;
  @ValidateIf((o: WebsiteItineraryDto) => o.nightlyVehiclePrices !== undefined)
  @IsArray()
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => WebsiteVehiclePriceDto)
  nightlyVehiclePrices?: WebsiteVehiclePriceDto[];
}
export class WebsiteUpdateItineraryDto extends WebsiteItineraryDto {
  @IsInt() @Min(1) version: number;
}
export class WebsiteCreateItineraryDto extends WebsiteItineraryDto {
  @IsInt() @Min(1) inquiryVersion: number;
}
export class WebsiteGenerateDto extends WebsiteVersionDto {
  @IsUUID() skeletonId: string;
}
export class WebsitePreviewQuery {
  @IsOptional()
  @IsIn(['true', 'false'])
  includeNoShopping?: 'true' | 'false';
}
export class WebsiteConfirmDto extends WebsiteVersionDto {
  @ValidateIf((o: WebsiteConfirmDto) => o.includeNoShopping !== undefined)
  @IsBoolean()
  includeNoShopping?: boolean;
  @IsInt() @Min(1) inquiryVersion: number;
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  acknowledgedWarnings: string[];
}
class ConfigBaseDto {
  @IsUUID() id: string;
  @IsIn(['enabled', 'disabled']) status: ConfigStatus;
}
export class WebsiteCityDto extends ConfigBaseDto implements WebsiteCity {
  @IsOptional() @IsUUID() imageId?: string | null;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(150) nameZh: string;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(150) nameEn: string;
  @IsDefined()
  @ValidateIf((o: WebsiteCityDto) => o.resourceId !== null)
  @IsUUID()
  resourceId: string | null;
}
export class WebsiteAttractionDto
  extends ConfigBaseDto
  implements WebsiteAttraction
{
  @ValidateIf((_: unknown, v: unknown) => v !== undefined)
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  address?: string;
  @IsOptional() @IsUUID() imageId?: string | null;
  @IsUUID() cityId: string;
  @IsDefined()
  @ValidateIf((o: WebsiteAttractionDto) => o.parentId !== null)
  @IsUUID()
  parentId: string | null;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(150) nameZh: string;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(150) nameEn: string;
  @IsDefined()
  @ValidateIf((o: WebsiteAttractionDto) => o.resourceId !== null)
  @IsUUID()
  resourceId: string | null;
  @IsIn(['attraction', 'component']) kind: 'attraction' | 'component';
  @IsBoolean() chargeable: boolean;
  @ValidateIf((_: unknown, v: unknown) => v !== undefined)
  @IsString()
  @Matches(/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/)
  price: string;
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  @Matches(/\S/u)
  descriptionZh: string;
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  @Matches(/\S/u)
  descriptionEn: string;
  @IsArray()
  @ArrayMaxSize(12)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(12, { each: true })
  recommendedMonths: number[];
}
export class WebsiteConfigHotelDto
  extends ConfigBaseDto
  implements WebsiteConfigHotel
{
  @ValidateIf((_: unknown, v: unknown) => v !== undefined)
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  address?: string;
  @IsUUID() cityId: string;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(150) nameZh: string;
  @Transform(trim) @IsString() @MaxLength(150) nameEn: string;
  @IsDefined()
  @ValidateIf((o: WebsiteConfigHotelDto) => o.resourceId !== null)
  @IsUUID()
  resourceId: string | null;
  // Required string so that 0 stays distinct from missing, null and empty.
  @IsString()
  @Matches(/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/)
  price: string;
}
export class WebsiteRouteVehicleOptionDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  vehicleType: string;
  @ApiPropertyOptional({ nullable: true, minimum: 1, maximum: 525600 })
  @ValidateIf((o: WebsiteRouteVehicleOptionDto) => o.durationMinutes !== null)
  @IsInt()
  @Min(1)
  @Max(525600)
  durationMinutes: number | null = null;
}
export class WebsiteRouteDto extends ConfigBaseDto implements WebsiteRoute {
  @ApiPropertyOptional({
    type: [WebsiteRouteVehicleOptionDto],
    maxItems: 100,
    description: '专车必传；其他交通方式禁止传入',
  })
  @ValidateIf(
    (o: WebsiteRouteDto) =>
      o.mode === 'private_vehicle' || o.vehicleOptions !== undefined,
  )
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique((option: WebsiteRouteVehicleOptionDto) => option?.vehicleType)
  @ValidateNested({ each: true })
  @Type(() => WebsiteRouteVehicleOptionDto)
  vehicleOptions?: WebsiteRouteVehicleOptionDto[];
  @ApiPropertyOptional({
    nullable: true,
    description: '公里；未知留空，非负，最多两位小数',
  })
  @ValidateIf((o: WebsiteLegDto) => o.distanceKm !== null)
  @IsString()
  @Matches(/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/)
  distanceKm: string | null = null;
  @ApiPropertyOptional({
    nullable: true,
    minimum: 1,
    maximum: 525600,
    description: '非专车路线时长；专车禁止传入',
  })
  @ValidateIf(
    (o: WebsiteRouteDto) =>
      o.durationMinutes !== undefined && o.durationMinutes !== null,
  )
  @IsInt()
  @Min(1)
  @Max(525600)
  durationMinutes?: number | null;

  @IsUUID() fromCityId: string;
  @IsUUID() toCityId: string;
  @IsIn(modes) mode: TransportMode;
  @IsString() @MinLength(1) @MaxLength(150) nameZh: string;
  @IsString() @MinLength(1) @MaxLength(150) nameEn: string;
  @IsIn(fees) feeState: FeeState;
}
export class WebsitePatternDto extends ConfigBaseDto implements WebsitePattern {
  @IsUUID() cityId: string;
  @IsString() @MinLength(1) @MaxLength(150) nameZh: string;
  @IsString() @MinLength(1) @MaxLength(150) nameEn: string;
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(200)
  @IsUUID(undefined, { each: true })
  attractionIds: string[];
}
export class WebsiteSkeletonDayDto {
  @IsUUID() cityId: string;
  @IsDefined()
  @ValidateIf((o: WebsiteSkeletonDayDto) => o.patternId !== null)
  @IsUUID()
  patternId: string | null;
}
export class WebsiteSkeletonDto
  extends ConfigBaseDto
  implements WebsiteSkeleton
{
  @IsString() @MinLength(1) @MaxLength(150) nameZh: string;
  @IsString() @MinLength(1) @MaxLength(150) nameEn: string;
  @IsArray()
  @ArrayMaxSize(365)
  @ValidateNested({ each: true })
  @Type(() => WebsiteSkeletonDayDto)
  days: WebsiteSkeletonDayDto[];
}
export class WebsiteTemplateDto
  extends ConfigBaseDto
  implements WebsiteTemplate
{
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(150) name: string;
  @IsString() @MinLength(1) @MaxLength(100) code: string;
  @IsString() @MinLength(1) @MaxLength(2000) zh: string;
  @IsString() @MinLength(1) @MaxLength(2000) en: string;
}
export class WebsiteConfigDto implements WebsiteConfig {
  @IsInt() @Min(0) version: number;
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => WebsiteCityDto)
  cities: WebsiteCityDto[];
  @IsArray()
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => WebsiteAttractionDto)
  attractions: WebsiteAttractionDto[];
  @IsArray()
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => WebsiteConfigHotelDto)
  hotels: WebsiteConfigHotelDto[];
  @IsArray()
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => WebsiteRouteDto)
  routes: WebsiteRouteDto[];
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => WebsitePatternDto)
  patterns: WebsitePatternDto[];
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => WebsiteSkeletonDto)
  skeletons: WebsiteSkeletonDto[];
  @IsArray()
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => WebsiteTemplateDto)
  templates: WebsiteTemplateDto[];
}
