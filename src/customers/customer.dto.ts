import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CustomerVersionDto {
  @IsInt() @Min(1) version!: number;
}
const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CustomerProfileDto extends CustomerVersionDto {
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(200) name!: string;
  @Transform(trim) @IsString() @MaxLength(2000) preferences!: string;
}
export class CustomerSourceDto extends CustomerVersionDto {
  @IsBoolean() included!: boolean;
}
