import { Type } from 'class-transformer';
import {
  IsUUID,
  IsString,
  IsInt,
  IsIn,
  IsOptional,
  IsArray,
  IsObject,
  Min,
  Max,
  MaxLength,
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  ValidateNested,
  IsDateString,
  Matches,
  ValidateIf,
  MinLength,
} from 'class-validator';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';

export class CardVersion {
  @IsInt() @Min(1) version: number;
}
class ImageAction {
  @Type(() => Number) @IsInt() @Min(1) version: number;
  @IsIn(['upload', 'sync', 'reset']) action: 'upload' | 'sync' | 'reset';
}
export class ChangeCityImages extends ImageAction {
  @IsOptional() @IsUUID() cityId?: string;
}
export class ChangeVisitImages extends ImageAction {
  @IsOptional() @IsUUID() eventId?: string;
}
export class SelectCard {
  @IsUUID() itineraryId: string;
  @ValidateIf((_: unknown, v: unknown) => v !== null) @IsUUID() previousCardId:
    string | null;
}
export class CardList extends PaginationQueryDto {
  @IsOptional()
  @IsIn(['waiting', 'draft', 'published', 'revoked', 'expired'])
  status?: string;
  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(/^[1-9]\d{3}-\d\d-\d\d$/)
  from?: string;
  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(/^[1-9]\d{3}-\d\d-\d\d$/)
  to?: string;
  @IsOptional() @IsUUID() ownerId?: string;
  @IsOptional() @IsUUID() operatorId?: string;
}
export class CardGuest {
  @IsUUID() id: string;
  @IsString() @MaxLength(150) name: string;
}
export class CardCity {
  @IsUUID() id: string;
  @IsString() @MaxLength(150) name: string;
  @IsString() @MaxLength(500) intro: string;
  @IsString() @MaxLength(500) seasonal: string;
  @IsString() @MaxLength(500) outfit: string;
}
export class CardHotel {
  @IsUUID() id: string;
  @IsString() @MaxLength(200) name: string;
  @IsString() @MaxLength(500) address: string;
  @IsIn(['candidate', 'stay']) choice: 'candidate' | 'stay';
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  guestIds: string[];
}
export class CardEvent {
  @IsUUID() id: string;
  @IsIn(['visit', 'meal', 'transport', 'service']) kind: string;
  @IsString() @MaxLength(500) name: string;
  @IsString() @MaxLength(4000) detail: string;
  @IsString() @MaxLength(500) address: string;
  @IsString() @MaxLength(100) time: string;
  @IsString() @MaxLength(80) number: string;
  @IsIn([
    'INCLUDED',
    'EXCLUDED',
    'OPTIONAL',
    'RECOMMENDED',
    'SELF_PAY',
    'UNKNOWN',
  ])
  feeState: string;
  @IsIn(['pickup', 'dropoff', 'both', '']) airport: string;
}
export class CardDay {
  @IsUUID() id: string;
  @ValidateIf((_: unknown, v: unknown) => v !== null)
  @IsDateString({ strict: true })
  @Matches(/^[1-9]\d{3}-\d\d-\d\d$/)
  date: string | null;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @IsUUID('all', { each: true })
  cityIds: string[];
  @IsString() @MaxLength(100) meetingTime: string;
  @IsString() @MaxLength(500) meetingPoint: string;
  @IsString() @MaxLength(1000) highlight: string;
  @IsString() @MaxLength(2000) tips: string;
  @IsIn(['none', 'self', 'arranged']) lodging: string;
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique((h: CardHotel) => h?.id)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => CardHotel)
  hotels: CardHotel[];
  @IsArray()
  @ArrayMaxSize(500)
  @ArrayUnique((e: CardEvent) => e?.id)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => CardEvent)
  events: CardEvent[];
  @IsArray()
  @ArrayMaxSize(1000)
  @ArrayUnique((f: Forecast) => f?.cityId)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => Forecast)
  forecasts: Forecast[];
}
export class Forecast {
  @IsUUID() cityId: string;
  @IsString() @MaxLength(500) text: string;
  @IsDateString({ strict: true }) updatedAt: string;
}
export class CardContent {
  @IsString() @MaxLength(300) title: string;
  @IsString() @MaxLength(2000) summary: string;
  @IsString() @MaxLength(3000) help: string;
  @IsString() @MaxLength(500) contact: string;
  @IsString() @MaxLength(500) emergency: string;
  @IsArray()
  @ArrayMaxSize(500)
  @ArrayUnique((g: CardGuest) => g?.id)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => CardGuest)
  guests: CardGuest[];
  @IsArray()
  @ArrayMaxSize(1000)
  @ArrayUnique((c: CardCity) => c?.id)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => CardCity)
  cities: CardCity[];
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(365)
  @ArrayUnique((d: CardDay) => d?.id)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => CardDay)
  days: CardDay[];
}
export class SaveCard extends CardVersion {
  @IsObject() @ValidateNested() @Type(() => CardContent) draft: CardContent;
}
export class GenerateCard extends CardVersion {
  @IsOptional() @IsUUID() cityId?: string;
  @IsOptional() @IsInt() @Min(1) @Max(365) dayNumber?: number;
}
export class VerifyGuest {
  @IsString() @MinLength(32) @MaxLength(100) token: string;
  @IsString() @MinLength(1) @MaxLength(150) name: string;
}
export class ReadGuest {
  @IsString() @MinLength(32) @MaxLength(100) token: string;
  @IsString() @MinLength(32) @MaxLength(200) session: string;
}
export class ReadGuestImage extends ReadGuest {
  @IsUUID() imageKey: string;
}
export class CardImages {
  @IsArray() @ArrayMaxSize(500) @IsUUID('all', { each: true }) ids: string[];
}

class ManualCity {
  @ValidateIf((_: unknown, value: unknown) => value !== null)
  @IsUUID()
  id: string | null;
  @IsString() @MaxLength(150) name: string;
}

class ManualDay {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(30)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ManualCity)
  cities: ManualCity[];
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  attractionIds: string[];
  @IsOptional() @IsUUID() hotelId?: string;
}

class ManualBasics {
  @IsString() @MaxLength(150) @Matches(/\S/u) customerName: string;
  @IsString() @MaxLength(300) @Matches(/\S/u) title: string;
  @IsInt() @Min(1) @Max(500) pax: number;
  @IsUUID() ownerId: string;
  @IsOptional() @IsUUID() operatorId?: string;
}

export class UpdateManualCard extends ManualBasics {
  @IsInt() @Min(1) version: number;
  @ValidateIf((_: unknown, value: unknown) => value !== null)
  @IsDateString({ strict: true })
  @Matches(/^[1-9]\d{3}-\d\d-\d\d$/)
  startDate: string | null;
}

export class ManualCard extends ManualBasics {
  @IsUUID() requestId: string;
  @IsDateString({ strict: true })
  @Matches(/^[1-9]\d{3}-\d\d-\d\d$/)
  startDate: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(365)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ManualDay)
  days: ManualDay[];
}
