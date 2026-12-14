import {
  UpdateCoordinatorDutyDto,
  UpdateUserBusinessGroupDto,
} from './dto/business-group.dto';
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
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import {
  NumberOptionResponse,
  StringOptionResponse,
} from '../common/dto/option-response.dto';
import {
  ApiCommonErrorResponses,
  ApiPaginatedResponse,
  ApiSuccessResponse,
} from '../common/swagger/api-response.decorator';
import {
  FeishuTestResponse,
  FeishuTestDto,
  CreateUserDto,
  CreatedUserResponse,
  ResetUserPasswordDto,
  UserBatchIdsQueryDto,
  UserQueryDto,
  UpdateUserDto,
  UserItemResponse,
  TourCodeSuggestionQueryDto,
  TourCodeSuggestionResponse,
} from './dto/user-management.dto';
import { Throttle } from '@nestjs/throttler';
import { UserManagementService } from './user-management.service';

@ApiTags('Users')
@ApiBearerAuth()
@ApiCommonErrorResponses()
@Controller('users')
export class UserManagementController {
  constructor(private readonly userManagement: UserManagementService) {}

  @Get()
  @Permissions('sys:user:list')
  @ApiOperation({ summary: 'List users' })
  @ApiPaginatedResponse(UserItemResponse, 'Paginated user list')
  getPage(
    @Query() query: UserQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.userManagement.getPage(query, user);
  }

  @Get('options/roles')
  @Permissions('sys:user:list')
  @ApiOperation({ summary: 'List assignable role options' })
  @ApiSuccessResponse({ type: StringOptionResponse, isArray: true })
  getRoleOptions(@CurrentUser() user: AuthenticatedUser) {
    return this.userManagement.getRoleOptions(user);
  }

  @Get('options/departments')
  @Permissions('sys:user:list')
  @ApiOperation({ summary: 'List department options' })
  @ApiSuccessResponse({ type: NumberOptionResponse, isArray: true })
  getDepartmentOptions(@CurrentUser() user: AuthenticatedUser) {
    return this.userManagement.getDepartmentOptions(user);
  }

  @Get('tour-code-suggestion')
  @Permissions('sys:user:create')
  @ApiOperation({ summary: 'Suggest an available tour code for a new user' })
  @ApiSuccessResponse({ type: TourCodeSuggestionResponse })
  suggestTourCode(@Query() query: TourCodeSuggestionQueryDto) {
    return this.userManagement.suggestTourCode(query);
  }

  @Get(':id/inquiry-impact')
  @Permissions('sys:user:list')
  inquiryImpact(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.userManagement.inquiryImpact(id, user);
  }

  @Get(':id')
  @Permissions('sys:user:list')
  @ApiOperation({ summary: 'Get user form data' })
  @ApiSuccessResponse({ type: UserItemResponse, description: 'User form data' })
  getFormData(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.userManagement.getFormData(id, user);
  }

  @Post()
  @Permissions('sys:user:create')
  @ApiOperation({ summary: 'Create a user' })
  @ApiSuccessResponse({
    status: HttpStatus.CREATED,
    type: CreatedUserResponse,
    description: 'Created user; includes a one-time password if omitted',
  })
  create(@Body() input: CreateUserDto, @CurrentUser() user: AuthenticatedUser) {
    return this.userManagement.create(input, user);
  }

  @Put(':id')
  @Permissions('sys:user:update')
  @ApiOperation({ summary: 'Update a user' })
  @ApiSuccessResponse({ type: UserItemResponse, description: 'Updated user' })
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: UpdateUserDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.userManagement.update(id, input, user);
  }

  @Put(':id/coordinator-duty')
  @Permissions('sys:user:update')
  @ApiOperation({
    summary: 'Set coordinator duty without changing account roles',
  })
  @ApiSuccessResponse({ type: UserItemResponse })
  updateCoordinatorDuty(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: UpdateCoordinatorDutyDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.userManagement.updateCoordinatorDuty(id, input, user);
  }

  @Put(':id/business-group')
  @Permissions('sys:business-group:update')
  @ApiOperation({ summary: 'Assign a Linxi account to a business group' })
  @ApiSuccessResponse({ type: UserItemResponse })
  updateBusinessGroup(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: UpdateUserBusinessGroupDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.userManagement.updateBusinessGroup(id, input, user);
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Permissions('sys:user:delete')
  @ApiOperation({
    summary: 'Soft-delete users',
    description:
      'Returns 409 USER_HAS_WHATSAPP_HISTORY if WhatsApp messages or documents reference a selected user as the actor. The entire batch rolls back.',
  })
  @ApiNoContentResponse()
  delete(
    @Query() query: UserBatchIdsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.userManagement.delete(query.ids, user);
  }

  @Post(':id/feishu-test')
  @HttpCode(HttpStatus.OK)
  @Permissions('sys:user:update')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Send a simulated Feishu reminder to a managed enabled user',
  })
  @ApiSuccessResponse({ type: FeishuTestResponse })
  testFeishu(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: FeishuTestDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.userManagement.testFeishu(id, input.template, user);
  }

  @Post(':id/force-logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Permissions('sys:user:reset-password')
  @ApiOperation({ summary: 'Sign a managed user out of all sessions' })
  @ApiNoContentResponse()
  forceLogout(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.userManagement.forceLogout(id, user);
  }

  @Post(':id/reset-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Permissions('sys:user:reset-password')
  @ApiOperation({ summary: 'Reset a user password and revoke refresh tokens' })
  @ApiNoContentResponse()
  resetPassword(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: ResetUserPasswordDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.userManagement.resetPassword(id, input.password, user);
  }
}
