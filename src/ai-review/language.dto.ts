import {
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { MAX_AI_INPUT_CHARS } from './review.dto';

const modes = ['translate', 'polish', 'email'] as const;
const statuses = ['running', 'completed', 'failed'] as const;
export class LanguageTaskDto {
  @IsUUID() requestId: string;
  @IsIn(modes) mode: (typeof modes)[number];
  @IsIn(['auto', 'zh-en', 'en-zh']) direction: 'auto' | 'zh-en' | 'en-zh';
  @IsString() @Matches(/\S/) @MaxLength(MAX_AI_INPUT_CHARS) input: string;
}

export class LanguageListDto extends PaginationQueryDto {
  @IsOptional() @IsIn(modes) mode?: (typeof modes)[number];
  @IsOptional() @IsIn(statuses) status?: (typeof statuses)[number];
  @IsOptional() @IsString() @MaxLength(100) actor?: string;
  @IsOptional() @IsISO8601() from?: string;
  @IsOptional() @IsISO8601() to?: string;
}
