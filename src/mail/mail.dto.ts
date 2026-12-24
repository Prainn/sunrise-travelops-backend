import { Type } from 'class-transformer';
import { ReplyTextRun } from './mail-format';
import { OmitType, PickType } from '@nestjs/swagger';
import { CustomerNotesDto } from '../whatsapp/whatsapp.dto';
import {
  IsArray,
  IsBoolean,
  IsObject,
  ValidateIf,
  ValidateNested,
  IsEmail,
  IsUUID,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Max,
  Min,
  Matches,
} from 'class-validator';
import { UpdateIntegrationRuntimeDto } from '../common/integration-runtime';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';

export class UpdateMailRuntimeDto extends UpdateIntegrationRuntimeDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsBoolean()
  sentSyncEnabled?: boolean;
}

export class MailListQuery extends PaginationQueryDto {
  @IsOptional() @IsIn(['unarchived', 'archived']) archiveStatus?:
    'unarchived' | 'archived';
  @IsOptional() @IsEmail() @MaxLength(254) mailbox?: string;
  @IsOptional() @IsIn(['all', 'unassigned', 'mine']) view?:
    'all' | 'unassigned' | 'mine';
  @IsOptional() @IsString() @MaxLength(200) declare keyword?: string;
}
export class MailDetailQuery extends PickType(MailListQuery, ['keyword']) {}
export class MailBodyQuery {
  @IsIn(['current', 'original', 'quote']) part:
    'current' | 'original' | 'quote';
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  quotePosition?: number;
}
export class ReadMailDto {
  @IsArray() @IsUUID('4', { each: true }) messageIds: string[];
}
export class MailVersionDto {
  @IsInt() @Min(1) version: number;
}
export class SendMailDto extends MailVersionDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsBoolean()
  asNew?: boolean;
}
export class AttachVehiclePdfDto extends MailVersionDto {
  @IsUUID() vehicleId: string;
  @Matches(/^[0-9a-f]{64}$/) vehicleVersion: string;
}
export class SetMailArchiveDto extends MailVersionDto {
  @IsBoolean() archived: boolean;
}
export class DeleteLocalMailDto extends MailVersionDto {
  @IsOptional() @IsInt() @Min(1) quotePosition?: number;
}
export class SaveMailDraftDto extends MailVersionDto {
  @IsArray() @IsEmail({}, { each: true }) to: string[];
  @IsArray() @IsEmail({}, { each: true }) cc: string[];
  @IsString() @MaxLength(998) @Matches(/^[^\r\n]*$/) subject: string;
  @IsString() @MaxLength(100000) body: string;
  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ReplyTextRun)
  replyContent?: ReplyTextRun[] | null;
}

export class ComposeMailDto extends OmitType(SaveMailDraftDto, [
  'version',
] as const) {
  @IsEmail() @MaxLength(254) mailbox: string;
}

export class MailCustomerNotesDto extends OmitType(CustomerNotesDto, [
  'contactInfo',
] as const) {}

export class BlockSenderDto extends MailVersionDto {
  @IsEmail() @MaxLength(254) sender: string;
}
export class MailBlacklistQuery extends PaginationQueryDto {
  @IsEmail() @MaxLength(254) mailbox: string;
}
