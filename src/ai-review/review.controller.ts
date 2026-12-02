import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import {
  CheckKeyDto,
  ReviewSettingsDto,
  ReviewListDto,
  StartReviewDto,
} from './review.dto';
import { WebsitePreviewQuery } from '../website/website.dto';
import { ReviewService } from './review.service';
import { ReviewSettings } from './review-settings.service';
@ApiTags('Website AI review')
@ApiBearerAuth()
@Controller('website')
export class ReviewController {
  constructor(
    private readonly reviews: ReviewService,
    private readonly settings: ReviewSettings,
  ) {}
  @Get('ai-reviews/settings')
  @Permissions('website:ai-review:list')
  config(@CurrentUser() u: AuthenticatedUser) {
    return this.settings.view(u);
  }
  @Put('ai-reviews/settings')
  @Permissions('website:ai-review:manage')
  save(@Body() dto: ReviewSettingsDto, @CurrentUser() u: AuthenticatedUser) {
    return this.settings.save(dto, u);
  }
  @Post('ai-reviews/check-key')
  @HttpCode(200)
  @Permissions('website:ai-review:manage')
  check(@Body() dto: CheckKeyDto, @CurrentUser() u: AuthenticatedUser) {
    return this.settings.check(dto, u);
  }
  @Get('ai-reviews')
  @Permissions('website:ai-review:list')
  list(@Query() q: ReviewListDto, @CurrentUser() u: AuthenticatedUser) {
    return this.reviews.list(q, u);
  }
  @Get('ai-reviews/usage-summary')
  @Permissions('website:ai-review:list')
  usageSummary(@CurrentUser() u: AuthenticatedUser) {
    return this.reviews.usageSummary(u);
  }
  @Get('ai-reviews/:id')
  @Permissions('website:ai-review:list')
  record(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.reviews.detail(id, u, true);
  }
  @Get('itineraries/:id/ai-review')
  @Permissions('website:itinerary:list')
  availability(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: WebsitePreviewQuery,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.reviews.availability(
      id,
      u,
      query.includeNoShopping !== 'false',
    );
  }
  @Get('itineraries/:id/ai-review/history')
  @Permissions('website:itinerary:list')
  history(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PaginationQueryDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.reviews.history(id, query, u);
  }
  @Post('itineraries/:id/ai-review')
  @HttpCode(202)
  @Permissions('website:itinerary:update')
  start(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StartReviewDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.reviews.start(id, dto, u);
  }
  @Get('itinerary-ai-reviews/:id')
  @Permissions('website:itinerary:list')
  result(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.reviews.detail(id, u, false);
  }
}
