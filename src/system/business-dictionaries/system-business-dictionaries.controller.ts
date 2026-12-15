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
  ApiSuccessResponse,
} from '../../common/swagger/api-response.decorator';
import {
  BusinessDictionaryCodeParamDto,
  BusinessDictionaryItemInputDto,
  BusinessDictionaryItemParamDto,
  BusinessDictionaryItemQueryDto,
  BusinessDictionaryItemResponse,
  BusinessDictionaryTypeInputDto,
  BusinessDictionaryTypeResponse,
} from './dto/business-dictionary.dto';
import { SystemBusinessDictionariesService } from './system-business-dictionaries.service';

@ApiTags('System')
@ApiBearerAuth()
@ApiCommonErrorResponses()
@Controller('system/business-dictionaries')
export class SystemBusinessDictionariesController {
  constructor(
    private readonly businessDictionaries: SystemBusinessDictionariesService,
  ) {}

  @Get()
  @Permissions('sys:business-dictionary:list')
  @ApiOperation({ summary: 'List business dictionary types and their items' })
  @ApiSuccessResponse({
    type: BusinessDictionaryTypeResponse,
    isArray: true,
    description: 'Business dictionary types',
  })
  getDictionaryTypes() {
    return this.businessDictionaries.getDictionaryTypes();
  }

  @Post()
  @Permissions('sys:business-dictionary:create')
  @ApiOperation({ summary: 'Create a business dictionary type' })
  @ApiSuccessResponse({
    status: HttpStatus.CREATED,
    type: BusinessDictionaryTypeResponse,
    description: 'Created business dictionary type',
  })
  createDictionaryType(
    @Body() input: BusinessDictionaryTypeInputDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.businessDictionaries.createDictionaryType(input, user.id);
  }

  @Put(':id')
  @Permissions('sys:business-dictionary:update')
  @ApiOperation({ summary: 'Update a business dictionary type' })
  @ApiSuccessResponse({
    type: BusinessDictionaryTypeResponse,
    description: 'Updated business dictionary type',
  })
  updateDictionaryType(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: BusinessDictionaryTypeInputDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.businessDictionaries.updateDictionaryType(id, input, user.id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Permissions('sys:business-dictionary:delete')
  @ApiOperation({ summary: 'Soft-delete a custom business dictionary type' })
  @ApiNoContentResponse()
  deleteDictionaryType(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.businessDictionaries.deleteDictionaryType(id, user.id);
  }

  @Get(':typeCode/items')
  @Permissions('sys:business-dictionary:list')
  @ApiOperation({ summary: 'List items in a business dictionary type' })
  @ApiSuccessResponse({
    type: BusinessDictionaryItemResponse,
    isArray: true,
    description: 'Business dictionary items',
  })
  getDictionaryItems(
    @Param() params: BusinessDictionaryCodeParamDto,
    @Query() query: BusinessDictionaryItemQueryDto,
  ) {
    return this.businessDictionaries.getDictionaryItems(params.typeCode, query);
  }

  @Post(':typeCode/items')
  @Permissions('sys:business-dictionary:create')
  @ApiOperation({ summary: 'Create a business dictionary item' })
  @ApiSuccessResponse({
    status: HttpStatus.CREATED,
    type: BusinessDictionaryItemResponse,
    description: 'Created business dictionary item',
  })
  createDictionaryItem(
    @Param() params: BusinessDictionaryCodeParamDto,
    @Body() input: BusinessDictionaryItemInputDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.businessDictionaries.createDictionaryItem(
      params.typeCode,
      input,
      user.id,
    );
  }

  @Put(':typeCode/items/:id')
  @Permissions('sys:business-dictionary:update')
  @ApiOperation({ summary: 'Update a business dictionary item' })
  @ApiSuccessResponse({
    type: BusinessDictionaryItemResponse,
    description: 'Updated business dictionary item',
  })
  updateDictionaryItem(
    @Param() params: BusinessDictionaryItemParamDto,
    @Body() input: BusinessDictionaryItemInputDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.businessDictionaries.updateDictionaryItem(
      params.typeCode,
      params.id,
      input,
      user.id,
    );
  }

  @Delete(':typeCode/items/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Permissions('sys:business-dictionary:delete')
  @ApiOperation({ summary: 'Soft-delete a business dictionary item' })
  @ApiNoContentResponse()
  deleteDictionaryItem(
    @Param() params: BusinessDictionaryItemParamDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.businessDictionaries.deleteDictionaryItem(
      params.typeCode,
      params.id,
      user.id,
    );
  }
}
