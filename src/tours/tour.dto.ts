import { Transform, Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import {
  ArrayMinSize,
  ArrayMaxSize,
  IsBoolean,
  IsArray,
  IsDefined,
  IsObject,
  MinLength,
  ValidateNested,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;
const UNITS = ['shengxu', 'linxi', 'website'] as const;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class TourScheduleDto {
  @IsIn(['flight', 'manual']) scheduleMode?: 'flight' | 'manual' = 'flight';
  @ValidateIf(
    (o: TourScheduleDto) =>
      o.scheduleMode === 'flight' || o.pickupFlightId !== undefined,
  )
  @IsUUID()
  pickupFlightId?: string;
  @ValidateIf(
    (o: TourScheduleDto) =>
      o.scheduleMode === 'flight' || o.dropFlightId !== undefined,
  )
  @IsUUID()
  dropFlightId?: string;
  @ValidateIf(
    (o: TourScheduleDto) =>
      o.scheduleMode === 'manual' || o.pickupAt !== undefined,
  )
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2} [0-2]\d:[0-5]\d$/)
  pickupAt?: string;
  @ValidateIf(
    (o: TourScheduleDto) =>
      o.scheduleMode === 'manual' || o.dropAt !== undefined,
  )
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2} [0-2]\d:[0-5]\d$/)
  dropAt?: string;
}

export class ManualTourSourceDto {
  @IsIn(UNITS) businessUnit: (typeof UNITS)[number];
  @IsUUID() countryItemId: string;
  @IsUUID() collectCoordinatorId: string;
  @IsOptional() @IsUUID() agencyId?: string;
  @Transform(trim) @IsString() @MaxLength(200) contactName = '';
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  itinerarySummary: string;
  @IsDateString({ strict: true }) @Matches(DATE) startDate: string;
  @IsInt() @Min(1) @Max(365) days: number;
}

export class GuideServiceTimeDto {
  @ApiProperty({ example: '2026-10-27', description: '上海自然日，含首尾日' })
  @IsDateString({ strict: true })
  @Matches(DATE)
  serviceStartDate: string;
  @ApiProperty({ example: '2026-10-27' })
  @IsDateString({ strict: true })
  @Matches(DATE)
  serviceEndDate: string;
}

export class GuideBusyInputDto extends GuideServiceTimeDto {
  @IsUUID() guideId: string;
}

export class TourGuideServiceInputDto extends GuideBusyInputDto {
  @IsOptional() @IsUUID() id?: string;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(100) language: string;
  @Transform(trim) @IsString() @MaxLength(2000) remark = '';
  @ApiPropertyOptional({
    description: '用户明确确认后回传可用性查询的冲突指纹，条件变化须重新确认',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  scheduleConflictToken?: string;
}

export class TourInputDto extends TourScheduleDto {
  @IsUUID() operatorId: string;
  @IsInt() @Min(0) @Max(10000) adults: number;
  @IsInt() @Min(0) @Max(10000) children: number;
  @IsInt() @Min(0) @Max(10000) leaders: number;
  @Transform(trim) @IsString() @MaxLength(100) language = '';
  @IsBoolean() shopping: boolean;
  @ApiProperty({
    type: [TourGuideServiceInputDto],
    description:
      '完整导游服务列表。只有本团操作计调及有管理权限的账号可调整，其他人新增时传空数组，编辑时原样回传。',
  })
  @IsDefined()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TourGuideServiceInputDto)
  guideServices: TourGuideServiceInputDto[];
  @Transform(trim) @IsString() @MaxLength(2000) remark = '';
}

/** 台账建团不接受人员/业务覆盖，这些值由台账继承。 */
export class DirectLedgerTourDto extends OmitType(TourInputDto, [
  'operatorId',
] as const) {
  @ApiPropertyOptional({
    maxLength: 160,
    description: '手动团号，省略时自动生成',
  })
  @ValidateIf((_o, value) => value !== undefined)
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  tourNo?: string;
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsBoolean() newCustomer?: boolean;
  @IsUUID() countryItemId!: string;
  @IsDateString({ strict: true }) @Matches(DATE) startDate!: string;
  @IsInt() @Min(1) @Max(365) days!: number;
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  itinerarySummary!: string;
  @Transform(trim) @IsString() @MaxLength(200) contactName = '';
}

export class TourNumberPreviewDto {
  @IsIn(UNITS) businessUnit!: (typeof UNITS)[number];
  @IsDateString({ strict: true }) @Matches(DATE) startDate!: string;
  @IsOptional() @IsUUID() countryItemId?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(100) countryCode?: string;
  @IsOptional() @IsUUID() numberCoordinatorId?: string;
}

export class TourNumberPreviewResponse {
  @ApiProperty() tourNo!: string;
}

export class CreateTourDto extends TourInputDto {
  @ApiPropertyOptional({
    maxLength: 160,
    description: '手动团号，省略时自动生成',
  })
  @ValidateIf((_o, value) => value !== undefined)
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  tourNo?: string;
  @ApiPropertyOptional({
    description: '自动编号所用的本业务计调，默认当前账号',
  })
  @IsOptional()
  @IsUUID()
  numberCoordinatorId?: string;
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsBoolean() newCustomer?: boolean;

  @ApiPropertyOptional({
    description: '系列询盘本次成团的实际开始日期，系列成团必填',
  })
  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(DATE)
  seriesStartDate?: string;
  @IsIn(['standard', 'website', 'manual']) sourceModule:
    'standard' | 'website' | 'manual';
  @ValidateIf(
    (o: CreateTourDto) =>
      o.sourceModule !== 'manual' || o.inquiryId !== undefined,
  )
  @IsUUID()
  inquiryId?: string;
  @ValidateIf(
    (o: CreateTourDto) =>
      o.sourceModule !== 'manual' || o.quoteId !== undefined,
  )
  @IsUUID()
  quoteId?: string;
  @ValidateIf(
    (o: CreateTourDto) =>
      o.sourceModule === 'manual' || o.manualSource !== undefined,
  )
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => ManualTourSourceDto)
  manualSource?: ManualTourSourceDto;
}

export class UpdateTourDto extends TourInputDto {
  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(DATE)
  seriesStartDate?: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => ManualTourSourceDto)
  manualSource?: ManualTourSourceDto;
  @IsInt() @Min(1) version: number;
}

export class CancelTourDto {
  @IsInt() @Min(1) version: number;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(500) reason!: string;
}

export class TourFilterOptionsQueryDto extends PaginationQueryDto {
  @IsIn(['collectCoordinator', 'operator', 'agency']) kind!:
    'collectCoordinator' | 'operator' | 'agency';
  @IsOptional() @IsIn(UNITS) businessUnit?: (typeof UNITS)[number];
  @IsOptional() @IsString() @MaxLength(200) declare keyword?: string;
}
export class TourQueryDto extends PaginationQueryDto {
  @IsOptional() @IsUUID() inquiryId?: string;
  @IsOptional() @IsUUID() collectCoordinatorId?: string;
  @IsOptional() @IsUUID() operatorId?: string;
  @IsOptional() @IsString() @MaxLength(200) agencyName?: string;
  @IsOptional() @IsIn(UNITS) businessUnit?: (typeof UNITS)[number];
  @IsOptional() @IsIn(['active', 'cancelled']) status?: string;
  @IsOptional() @IsUUID() guideId?: string;
  @IsOptional() @IsDateString({ strict: true }) @Matches(DATE) from?: string;
  @IsOptional() @IsDateString({ strict: true }) @Matches(DATE) to?: string;
}

export class TourSourceQueryDto {
  @IsIn(['standard', 'website']) sourceModule: 'standard' | 'website';
  @IsOptional() @IsString() @MaxLength(100) keyword?: string;
}

export class TourOperatorQueryDto {
  @IsIn(UNITS) businessUnit: (typeof UNITS)[number];
}

export class TourFlightQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ default: 1, minimum: 1 })
  declare page: number;
  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  declare pageSize: number;
  @ApiPropertyOptional({ maxLength: 100 })
  @Transform(trim)
  @IsOptional()
  @IsString()
  @MaxLength(100)
  declare keyword?: string;
  @ApiPropertyOptional({
    enum: UNITS,
    description:
      'Required for headquarters; otherwise defaults to the current business scope',
  })
  @IsOptional()
  @IsIn(UNITS)
  businessUnit?: (typeof UNITS)[number];
}

export class TourFlightOptionResponse {
  @ApiProperty({ format: 'uuid' }) id: string;
  @ApiProperty() flightNumber: string;
  @ApiProperty() departureTime: string;
  @ApiProperty() arrivalTime: string;
  @ApiProperty() departureCode: string;
  @ApiProperty() departureName: string;
  @ApiProperty() departureEnglishName: string;
  @ApiProperty() arrivalCode: string;
  @ApiProperty() arrivalName: string;
  @ApiProperty() arrivalEnglishName: string;
}

export class TourLanguageQueryDto extends PaginationQueryDto {
  @IsOptional() @IsString() @MaxLength(100) declare keyword?: string;
}

export class TourGuideQueryDto extends GuideServiceTimeDto {
  @ApiProperty({
    description: '按导游姓名包含搜索；去首尾空白，不解析通配符',
    maxLength: 150,
  })
  @Transform(trim)
  @IsString()
  @IsOptional()
  @MaxLength(150)
  keyword?: string;
  @Type(() => Number) @IsInt() @Min(1) page = 1;
  @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize = 20;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(100) language: string;
  @IsIn(UNITS) businessUnit: (typeof UNITS)[number];
  @IsOptional() @IsUUID() excludeTourId?: string;
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => GuideBusyInputDto)
  otherServices?: GuideBusyInputDto[];
}

export class TourGuideBatchDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => TourGuideQueryDto)
  queries: TourGuideQueryDto[];
}
export class TourGuideOptionResponse {
  @ApiProperty({ format: 'uuid' }) id: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty({ type: String, nullable: true }) language: string | null;
}

export class GuideConflictTourResponse {
  @ApiProperty() tourNo: string;
  @ApiProperty({ enum: UNITS }) businessUnit: (typeof UNITS)[number];
  @ApiProperty() serviceStartDate: string;
  @ApiProperty() serviceEndDate: string;
}

export class GuideConflictLeaveResponse {
  @ApiProperty() startDate: string;
  @ApiProperty() endDate: string;
}

export class GuideConflictSiblingResponse {
  @ApiProperty({ description: '请求 otherServices 数组中的零基下标' })
  otherServiceIndex: number;
  @ApiProperty() serviceStartDate: string;
  @ApiProperty() serviceEndDate: string;
}

export class GuideUnavailableReasonResponse {
  @ApiProperty({
    enum: [
      'GUIDE_DISABLED',
      'LANGUAGE_MISMATCH',
      'LEAVE_CONFLICT',
      'SCHEDULE_CONFLICT',
      'FORM_CONFLICT',
    ],
  })
  code:
    | 'GUIDE_DISABLED'
    | 'LANGUAGE_MISMATCH'
    | 'LEAVE_CONFLICT'
    | 'SCHEDULE_CONFLICT'
    | 'FORM_CONFLICT';
  @ApiProperty() message: string;
  @ApiPropertyOptional() expectedLanguage?: string;
  @ApiPropertyOptional({ type: String, nullable: true }) actualLanguage?:
    string | null;
  @ApiPropertyOptional({ type: [GuideConflictLeaveResponse] })
  leaves?: GuideConflictLeaveResponse[];
  @ApiPropertyOptional({ type: [GuideConflictTourResponse] })
  tours?: GuideConflictTourResponse[];
  @ApiPropertyOptional({ type: [GuideConflictSiblingResponse] })
  services?: GuideConflictSiblingResponse[];
}

export class UnavailableTourGuideResponse extends TourGuideOptionResponse {
  @ApiProperty({ type: [GuideUnavailableReasonResponse] })
  reasons: GuideUnavailableReasonResponse[];
  @ApiProperty() canOverride: boolean;
  @ApiPropertyOptional() scheduleConflictToken?: string;
}

export class TourGuideSearchResponse {
  @ApiProperty({ enum: ['available', 'not_found', 'unavailable'] })
  status: 'available' | 'not_found' | 'unavailable';
  @ApiProperty({ description: '本次姓名搜索的后端提示，不是响应外层 message' })
  message: string;
  @ApiProperty() matchedCount: number;
  @ApiProperty() total: number;
  @ApiProperty() page: number;
  @ApiProperty() pageSize: number;
  @ApiProperty({ type: [TourGuideOptionResponse] })
  list: TourGuideOptionResponse[];
  @ApiProperty({ type: [UnavailableTourGuideResponse] })
  unavailable: UnavailableTourGuideResponse[];
}

export class RatingScoreDto {
  @IsInt() @Min(0) version: number;
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  selfScore?: number | null;
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  managerScore?: number | null;
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  collectScore?: number | null;
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  operatorScore?: number | null;
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  carPurchase?: number | null;
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  recommendedSelfPay?: number | null;
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  praise?: number | null;
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  designated?: number | null;
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  incident?: number | null;
}

export class RatingQueryDto extends PaginationQueryDto {
  @IsOptional() @IsUUID() guideId?: string;
}

export class LeaveInputDto {
  @IsUUID() guidePersonId: string;
  @IsDateString({ strict: true }) @Matches(DATE) startDate: string;
  @IsDateString({ strict: true }) @Matches(DATE) endDate: string;
  @Transform(trim) @IsString() @MaxLength(200) reason = '';
  @Transform(trim) @IsString() @MaxLength(2000) remark = '';
}

export class UpdateLeaveDto extends LeaveInputDto {
  @IsInt() @Min(1) version: number;
}

export class LeaveQueryDto extends PaginationQueryDto {
  @IsOptional() @IsUUID() guidePersonId?: string;
  @IsOptional() @IsDateString({ strict: true }) @Matches(DATE) from?: string;
  @IsOptional() @IsDateString({ strict: true }) @Matches(DATE) to?: string;
}
