import { MeterFeature } from './call-meter';
import { MAX_DOCUMENT_BYTES } from '../media/media.document-format';
import {
  Body,
  UploadedFile,
  UseFilters,
  UseInterceptors,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { InquiryDocumentUploadFilter } from '../inquiries/inquiry-document-upload.filter';
import type { InquiryDocumentFile } from '../inquiries/parse-inquiry-document';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import {
  ApiOperation,
  ApiTags,
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
} from '@nestjs/swagger';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import {
  CheckKeyDto,
  CostOverviewDto,
  MAX_AI_INPUT_CHARS,
  ReviewSettingsDto,
  ReviewListDto,
  StartReviewDto,
  StandaloneReviewDto,
} from './review.dto';
import { WebsitePreviewQuery } from '../website/website.dto';
import { LanguageService } from './language.service';
import { LanguageListDto, LanguageTaskDto } from './language.dto';
import { ReviewService } from './review.service';
import { ReviewSettings } from './review-settings.service';
const documentUploadOptions = {
  limits: {
    fileSize: MAX_DOCUMENT_BYTES,
    files: 1,
    fields: 2,
    fieldSize: 64000,
  },
  defParamCharset: 'utf8',
};

@ApiTags('Website AI review')
@ApiBearerAuth()
@Controller('website')
export class ReviewController {
  constructor(
    private readonly language: LanguageService,
    private readonly reviews: ReviewService,
    private readonly settings: ReviewSettings,
  ) {}
  @Get('language-tools')
  @Permissions('website:ai-review:submit')
  tools(@CurrentUser() user: AuthenticatedUser) {
    return this.language.tools(user);
  }

  @MeterFeature('language')
  @Post('language-tasks')
  @HttpCode(202)
  @Permissions('website:ai-review:submit')
  startLanguage(
    @Body() body: LanguageTaskDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.language.start(body, user);
  }

  @Get('language-tasks/:id')
  @Permissions('website:ai-review:submit')
  languageResult(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.language.result(id, user);
  }

  @Get('language-records')
  @Permissions('website:ai-review:list')
  languageRecords(
    @Query() query: LanguageListDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.language.list(query, user);
  }

  @MeterFeature('review')
  @Post('document-reviews')
  @HttpCode(202)
  @Permissions('website:ai-review:submit')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['requestId'],
      anyOf: [{ required: ['file'] }, { required: ['requirements'] }],
      properties: {
        requestId: { type: 'string', format: 'uuid' },
        file: { type: 'string', format: 'binary' },
        requirements: { type: 'string', maxLength: MAX_AI_INPUT_CHARS },
      },
    },
  })
  @UseFilters(new InquiryDocumentUploadFilter(MAX_DOCUMENT_BYTES))
  @UseInterceptors(FileInterceptor('file', documentUploadOptions))
  submitDocument(
    @Body() dto: StandaloneReviewDto,
    @CurrentUser() user: AuthenticatedUser,
    @UploadedFile() file?: InquiryDocumentFile,
  ) {
    return this.reviews.startDocument(dto, user, file);
  }
  @Get('document-reviews')
  @Permissions('website:ai-review:submit')
  myDocuments(
    @Query() q: PaginationQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reviews.myDocuments(q, user);
  }
  @Get('document-reviews/:id')
  @Permissions('website:ai-review:submit')
  document(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reviews.detail(id, user, 'standalone');
  }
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
  @MeterFeature('check')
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
  @Get('ai-reviews/cost-overview')
  @ApiOperation({
    deprecated: true,
    description: '请改用 GET /api/website/assistant/usage?view=features',
  })
  @Permissions('website:ai-review:list')
  overview(@Query() q: CostOverviewDto, @CurrentUser() u: AuthenticatedUser) {
    return this.reviews.overview(q, u);
  }
  @Get('ai-reviews/:id')
  @Permissions('website:ai-review:list')
  record(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.reviews.detail(id, u, 'management');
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
  @MeterFeature('review')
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
    return this.reviews.detail(id, u, 'itinerary');
  }
}
