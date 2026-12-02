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
export const MODELS = ['deepseek-flash', 'deepseek-v4-pro'] as const;
export type Model = (typeof MODELS)[number];
export class CheckKeyDto {
  @IsIn(MODELS) model: Model;
  @IsOptional() @IsString() @Matches(/^\S{5,512}$/) apiKey?: string;
}
export class ReviewSettingsDto extends CheckKeyDto {
  @IsInt() @Min(1) version: number;
  @IsBoolean() enabled: boolean;
  @IsString() @Matches(/\S/) @MaxLength(32000) prompt: string;
}
export class StartReviewDto extends WebsiteConfirmDto {
  @IsUUID() requestId: string;
}
export class ReviewListDto extends PaginationQueryDto {
  @IsOptional() @IsUUID() itineraryId?: string;
  @IsOptional() @IsUUID() ownerId?: string;
  @IsOptional() @IsIn(['running', 'completed', 'failed']) status?: string;
  @IsOptional() @IsISO8601() from?: string;
  @IsOptional() @IsISO8601() to?: string;
}
