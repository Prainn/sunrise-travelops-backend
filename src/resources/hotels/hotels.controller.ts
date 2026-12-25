import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNoContentResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import {
  ApiCommonErrorResponses,
  ApiPaginatedResponse,
  ApiSuccessResponse,
} from '../../common/swagger/api-response.decorator';
import {
  CreateHotelDto,
  HotelQueryDto,
  HotelResponse,
  UpdateHotelDto,
} from './dto/hotel.dto';
import { HotelsService } from './hotels.service';
import {
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  ArrayUnique,
  IsUUID,
} from 'class-validator';
class HotelDetailsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  ids: string[];
}
@ApiTags('Resources')
@ApiBearerAuth()
@ApiCommonErrorResponses()
@Controller('resources/hotels')
export class HotelsController {
  constructor(private readonly service: HotelsService) {}
  @Post('details')
  @HttpCode(200)
  @Permissions('resource:hotel:list')
  @ApiOperation({ summary: '批量读取酒店详情' })
  @ApiSuccessResponse({ type: HotelResponse, isArray: true })
  details(@Body() body: HotelDetailsDto) {
    return this.service.details(body.ids);
  }
  @Get()
  @Permissions('resource:hotel:list')
  @ApiOperation({ summary: 'List hotels' })
  @ApiPaginatedResponse(HotelResponse)
  list(@Query() query: HotelQueryDto) {
    return this.service.list(query);
  }
  @Get(':id')
  @Permissions('resource:hotel:list')
  @ApiOperation({ summary: 'Get a hotel' })
  @ApiSuccessResponse({ type: HotelResponse })
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.service.get(id);
  }
  @Post()
  @Permissions('resource:hotel:create')
  @ApiOperation({ summary: 'Create a hotel' })
  @ApiSuccessResponse({ status: HttpStatus.CREATED, type: HotelResponse })
  create(
    @Body() input: CreateHotelDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.create(input, user.id);
  }
  @Put(':id')
  @Permissions('resource:hotel:update')
  @ApiOperation({ summary: 'Update a hotel' })
  @ApiSuccessResponse({ type: HotelResponse })
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: UpdateHotelDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.update(id, input, user.id);
  }
  @Delete(':id')
  @Permissions('resource:hotel:delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a hotel' })
  @ApiNoContentResponse()
  delete(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.delete(id, user.id);
  }
}
