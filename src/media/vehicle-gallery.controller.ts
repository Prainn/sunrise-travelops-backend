import { readImageBytes } from './media.images';
import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiTags,
  ApiConsumes,
  ApiBody,
  ApiProduces,
} from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { DataSource } from 'typeorm';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { AuthenticatedUser } from '../auth/auth.types';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { chatFail } from '../whatsapp/whatsapp.policy';
import { imageFile, imageUploadOptions } from './media.controller';
import { MediaService } from './media.service';
import {
  lockedVehicle,
  requireGallery,
  vehicleRows,
  VehicleRow,
} from './vehicle-gallery';

class VehicleQuery extends PaginationQueryDto {
  @IsOptional() @IsIn(['whatsapp', 'mail']) channel?: 'whatsapp' | 'mail';
}
class VehiclePhotoDto {
  @IsUUID() assetId: string;
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : value,
  )
  @IsString()
  @MaxLength(160)
  @Matches(/^[^\n]*(?:\n[^\n]*){0,2}$/)
  description = '';
}
class GalleryVersionDto {
  @Matches(/^[0-9a-f]{64}$/) version: string;
}
class SaveGalleryDto extends GalleryVersionDto {
  @IsArray()
  @ArrayMaxSize(10)
  @ArrayUnique((p: VehiclePhotoDto) => p?.assetId)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => VehiclePhotoDto)
  photos: VehiclePhotoDto[];
}

@ApiTags('Website vehicle galleries')
@ApiBearerAuth()
@Controller('website/vehicle-galleries')
export class VehicleGalleryController {
  constructor(
    private readonly db: DataSource,
    private readonly media: MediaService,
  ) {}
  private check(user: AuthenticatedUser) {
    if (!['headquarters', 'website'].includes(user.scope))
      chatFail('AUTH_FORBIDDEN', '无独立站访问权限', 403);
    requireGallery(this.media.config);
  }

  @Get()
  @Permissions('website:config:list')
  async list(
    @Query() query: VehicleQuery,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    this.check(user);
    const { page, pageSize, channel } = query;
    const where = `FROM resource_transports t WHERE t.deleted_at IS NULL
      AND (t.code ILIKE $1 OR t.name ILIKE $1)
      AND ($2::int=0 OR (t.status='enabled' AND (SELECT count(*) FROM website_vehicle_photos p
        JOIN oss_resources r ON r.id=p.asset_id WHERE p.transport_id=t.id AND p.position IS NOT NULL
        AND r.environment=$3 AND r.state='ready') >= $2))`;
    const params = [
      `%${query.keyword?.trim() ?? ''}%`,
      channel === 'whatsapp' ? 2 : channel === 'mail' ? 1 : 0,
      this.media.config.environment,
    ];
    const [count] = await this.db.query<{ total: number }[]>(
      `SELECT count(*)::int total ${where}`,
      params,
    );
    const rows = await this.db.query<VehicleRow[]>(
      `SELECT id,name,code,seats,status ${where} ORDER BY code,id LIMIT $4 OFFSET $5`,
      [...params, pageSize, (page - 1) * pageSize],
    );
    return {
      list: await vehicleRows(this.db.manager, this.media.config, rows),
      total: count.total,
      page,
      pageSize,
    };
  }

  @Post(':id/photos')
  @Permissions('website:config:update')
  @UseInterceptors(FileInterceptor('file', imageUploadOptions))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  async upload(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    this.check(user);
    const [row] = await this.db.query<{ id: string }[]>(
      'SELECT id FROM resource_transports WHERE id=$1 AND deleted_at IS NULL',
      [id],
    );
    if (!row) chatFail('NOT_FOUND', '车型不存在', 404);
    const f = imageFile(file);
    const asset = await this.media.upload(
      f.buffer,
      f.originalname,
      user,
      undefined,
      true,
    );
    await this.db.query(
      'INSERT INTO website_vehicle_photos(asset_id,transport_id,updated_by) VALUES($1,$2,$3)',
      [asset.id, id, user.id],
    );
    return {
      assetId: asset.id,
      description: '',
      originalUrl: asset.originalUrl,
      thumbnailUrl: asset.thumbnailUrl,
    };
  }

  @Put(':id')
  @Permissions('website:config:update')
  async save(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: SaveGalleryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    this.check(user);
    return this.db.transaction(async (m) => {
      const row = await lockedVehicle(m, this.media.config, id, input.version);
      const ids = input.photos.map((p) => p.assetId.toLowerCase());
      const allowed = await m.query<{ id: string }[]>(
        `SELECT r.id FROM website_vehicle_photos p JOIN oss_resources r ON r.id=p.asset_id
        WHERE p.transport_id=$1 AND r.id=ANY($2::uuid[]) AND r.environment=$3 AND r.state='ready'
          AND (p.position IS NOT NULL OR r.actor_id=$4) ORDER BY r.id FOR UPDATE OF r`,
        [id, ids, this.media.config.environment, user.id],
      );
      if (allowed.length !== ids.length)
        chatFail('VALIDATION_ERROR', '图片重复、不可用或不属于该车型', 400);
      await m.query(
        `UPDATE website_vehicle_photos p SET position=NULL,description='',updated_at=now(),updated_by=$2
        FROM oss_resources r WHERE p.transport_id=$1 AND p.position IS NOT NULL AND r.id=p.asset_id AND r.environment=$3`,
        [id, user.id, this.media.config.environment],
      );
      await m.query(
        `UPDATE website_vehicle_photos p SET position=u.pos,description=u.description,updated_at=now(),updated_by=$3
        FROM unnest($1::uuid[],$2::text[]) WITH ORDINALITY u(id,description,pos) WHERE p.asset_id=u.id`,
        [ids, input.photos.map((p) => p.description), user.id],
      );
      const { name, code, seats, status } = row;
      return (
        await vehicleRows(m, this.media.config, [
          { id: row.id, name, code, seats, status },
        ])
      )[0];
    });
  }

  // Read via the authenticated API so PDF generation doesn't depend on CDN CORS.
  @Get(':id/photos/:assetId')
  @Permissions('website:config:list')
  @Header('Cache-Control', 'private, no-store')
  @ApiProduces('image/jpeg')
  async photo(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('assetId', ParseUUIDPipe) assetId: string,
    @Query() query: GalleryVersionDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    this.check(user);
    const gallery = await this.db.transaction((m) =>
      lockedVehicle(m, this.media.config, id, query.version),
    );
    const photo = gallery.photos.find(
      (p) => p.assetId === assetId.toLowerCase(),
    );
    if (gallery.status !== 'enabled' || !photo)
      chatFail('NOT_FOUND', '车型图片不存在', 404);
    try {
      const response = await fetch(photo.originalUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      const bytes = await readImageBytes(response);
      return new StreamableFile(bytes, { type: 'image/jpeg' });
    } catch {
      chatFail('CONFLICT', '读取车型图片失败，请重试', 409);
    }
  }
}
