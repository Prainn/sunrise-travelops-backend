import {
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { WebsiteConfirmDto } from '../website/website.dto';
import type { WebsiteValidation } from '../website/website.types';

export const availabilityReasonMessages = {
  no_permission: '无行程操作权限',
  locked: '行程或询盘已锁定',
  disabled: 'AI 审查已停用',
  missing_api_key: '未配置 DeepSeek API Key',
  validation_errors: '当前版本未通过全部行程校验',
} as const;
export type AvailabilityReasonCode = keyof typeof availabilityReasonMessages;
export interface ReviewAvailabilityDto {
  version: number;
  inquiryVersion: number;
  eligible: boolean;
  reasons: string[];
  reasonCodes: AvailabilityReasonCode[];
  warnings: WebsiteValidation[];
  channels: { mail: number; whatsapp: number };
  latest: { id: string; status: string } | null;
  materialStatus: 'unknown' | 'changed' | 'unchanged';
}

export const MODELS = ['deepseek-flash', 'deepseek-v4-pro'] as const;
export type Model = (typeof MODELS)[number];
export class CheckKeyDto {
  @IsIn(MODELS) model: Model;
  @IsOptional() @IsString() @Matches(/^\S{5,512}$/) apiKey?: string;
}
export class ReviewSettingsDto extends CheckKeyDto {
  @IsInt() @Min(1) version: number;
  @IsBoolean() enabled: boolean;
  @IsBoolean() translationEnabled: boolean;
  @IsBoolean() polishEnabled: boolean;
  @IsString() @Matches(/\S/) @MaxLength(32000) prompt: string;
}
export class StartReviewDto extends WebsiteConfirmDto {
  @IsUUID() requestId: string;
}
export const MAX_AI_INPUT_CHARS = 6000;
export class StandaloneReviewDto {
  @IsUUID() requestId: string;
  @IsOptional()
  @IsString()
  @MaxLength(MAX_AI_INPUT_CHARS)
  requirements?: string;
}
export type ReviewView = 'itinerary' | 'management' | 'standalone';
export class ReviewListDto extends PaginationQueryDto {
  @IsOptional() @IsUUID() itineraryId?: string;
  @IsOptional() @IsUUID() ownerId?: string;
  @IsOptional() @IsIn(['running', 'completed', 'failed']) status?: string;
  @IsOptional() @IsISO8601() from?: string;
  @IsOptional() @IsISO8601() to?: string;
}

export class ConversationSettingsDto {
  @IsInt() @Min(1) version: number;
  @IsBoolean() suggestionEnabled: boolean;
  @IsBoolean() messageTranslationEnabled: boolean;
}
export class CostOverviewDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  from?: string;
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  to?: string;
}
export class SuggestionPreferenceDto {
  @IsBoolean() enabled: boolean;
}
export class SuggestionDto {
  @IsString() @Matches(/\S/) @MaxLength(4096) draft: string;
}
