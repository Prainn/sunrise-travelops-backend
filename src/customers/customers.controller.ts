import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { ApiCommonErrorResponses } from '../common/swagger/api-response.decorator';
import { CustomerProfileDto, CustomerSourceDto } from './customer.dto';
import { CustomersService } from './customers.service';

@ApiTags('Website customers')
@ApiBearerAuth()
@ApiCommonErrorResponses()
@Controller('website/customers')
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}
  @Get()
  @Permissions('website:customer:list')
  list(
    @Query() query: PaginationQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.customers.list(query, user);
  }
  @Put(':id')
  @Permissions('website:customer:list', 'website:customer:update')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: CustomerProfileDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.customers.update(id, input, user);
  }
  @Put(':id/sources/mail/:messageId')
  @Permissions(
    'website:customer:list',
    'website:customer:update',
    'mail:thread:list',
  )
  mail(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) sourceId: string,
    @Body() input: CustomerSourceDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.customers.source(id, 'mail', sourceId, input, user);
  }
  @Put(':id/sources/whatsapp/:conversationId')
  @Permissions(
    'website:customer:list',
    'website:customer:update',
    'whatsapp:conversation:list',
  )
  whatsapp(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('conversationId', ParseUUIDPipe) sourceId: string,
    @Body() input: CustomerSourceDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.customers.source(id, 'whatsapp', sourceId, input, user);
  }
}
