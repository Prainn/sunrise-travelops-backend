import { BatchUpload, checkBatch } from '../common/batch-upload';
import {
  BusinessCandidateQuery,
  LinkBusinessDto,
} from '../website/inbox-business-links';
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { imageFile, imageUploadOptions } from '../media/media.controller';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiTags,
  ApiOkResponse,
  ApiProduces,
  ApiResponse,
} from '@nestjs/swagger';
import { DOC_MIME, MAX_DOCUMENT_BYTES } from '../media/media.document-format';
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { UpdateIntegrationRuntimeDto } from '../common/integration-runtime';
import { WhatsappService } from './whatsapp.service';
import {
  AssignChatDto,
  ChatDetailQuery,
  ChatListQuery,
  ChatStateDto,
  ChatVersionDto,
  CreateChatInquiryDto,
  CustomerNotesDto,
  MessageListQuery,
  ReadChatDto,
  RetryMessageDto,
  SendTextDto,
  SendReactionDto,
  SendImageBatchDto,
  SendVehicleDto,
  SendDocumentDto,
} from './whatsapp.dto';
@ApiTags('WhatsApp Workbench')
@ApiBearerAuth()
@Controller('whatsapp')
export class WhatsappController {
  constructor(private readonly service: WhatsappService) {}
  @Post('conversations/:id/documents')
  @Permissions('whatsapp:message:send')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 0 },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  uploadDocument(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.uploadDocument(id, file, user);
  }
  @Post('conversations/:id/document-messages')
  @Permissions('whatsapp:message:send')
  sendDocument(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: SendDocumentDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.enqueueDocument(id, input, user);
  }
  @Get('conversations/:id/messages/:messageId/document-download')
  @Permissions('whatsapp:conversation:list')
  @Header('Cache-Control', 'private, no-store')
  documentDownload(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.documentDownload(id, messageId, user);
  }
  @Get('conversations/:id/messages/:messageId/document-preview')
  @Permissions('whatsapp:conversation:list')
  @ApiProduces(DOC_MIME.pdf, DOC_MIME.docx)
  @ApiResponse({ status: 413, description: '原文件超过预览大小上限' })
  @ApiResponse({
    status: 415,
    description: 'DOC 或未通过安全检查的 DOCX 不支持预览',
  })
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Content-Security-Policy', 'sandbox')
  documentPreview(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.documentPreview(id, messageId, user);
  }
  @Post('conversations/:id/images/batch')
  @Permissions('whatsapp:message:send')
  @BatchUpload()
  uploadBatch(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFiles() files: Express.Multer.File[],
    @CurrentUser() user: AuthenticatedUser,
  ) {
    checkBatch(files);
    return this.service.uploadImages(id, files, user);
  }
  @Post('conversations/:id/images')
  @Permissions('whatsapp:message:send')
  @UseInterceptors(FileInterceptor('file', imageUploadOptions))
  uploadImage(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.uploadImage(id, imageFile(file), user);
  }
  @Post('conversations/:id/vehicle-messages')
  @Permissions('whatsapp:message:send', 'website:config:list')
  sendVehicle(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: SendVehicleDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.enqueueVehicle(id, input, user);
  }
  @Post('conversations/:id/image-message-batches')
  @Permissions('whatsapp:message:send')
  sendImageBatch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: SendImageBatchDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.enqueueImageBatch(id, input, user);
  }
  @Get('conversations')
  @Header('Cache-Control', 'private, no-store')
  @Permissions('whatsapp:conversation:list')
  list(@Query() query: ChatListQuery, @CurrentUser() user: AuthenticatedUser) {
    return this.service.list(query, user);
  }
  @Get('summary')
  @Permissions('whatsapp:conversation:list')
  summary(@CurrentUser() user: AuthenticatedUser) {
    return this.service.summary(user);
  }
  @Get('owners')
  @Permissions('whatsapp:conversation:assign')
  owners(@CurrentUser() user: AuthenticatedUser) {
    return this.service.owners(user);
  }
  @Get('conversations/:id/business-links/candidates')
  @Permissions('whatsapp:conversation:update', 'website:inquiry:list')
  candidates(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: BusinessCandidateQuery,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.businessCandidates(id, q, u);
  }
  @Put('conversations/:id/business-links')
  @Permissions('whatsapp:conversation:update', 'website:inquiry:list')
  linkBusiness(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: LinkBusinessDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.linkBusiness(id, input, u);
  }
  @Get('conversations/:id')
  @Header('Cache-Control', 'private, no-store')
  @Permissions('whatsapp:conversation:list')
  detail(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ChatDetailQuery,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.detail(id, user, query.keyword);
  }
  @Get('conversations/:id/messages')
  @Permissions('whatsapp:conversation:list')
  messages(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: MessageListQuery,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.messages(id, query, user);
  }
  @Get('conversations/:id/customer-notes')
  @Permissions('whatsapp:conversation:list')
  customerNotes(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.customerNotes(id, user);
  }
  @Put('conversations/:id/customer-notes')
  @Permissions('whatsapp:conversation:update')
  saveCustomerNotes(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: CustomerNotesDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.saveCustomerNotes(id, input, user);
  }
  @Get('conversations/:id/actions')
  @Permissions('whatsapp:conversation:list')
  actions(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PaginationQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.actions(id, query, user);
  }
  @Post('conversations/:id/assign')
  @HttpCode(200)
  @Permissions('whatsapp:conversation:assign')
  assign(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: AssignChatDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.assign(id, input, user);
  }
  @Post('conversations/:id/state')
  @HttpCode(200)
  @Permissions('whatsapp:conversation:update')
  state(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: ChatStateDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.setState(id, input, user);
  }
  @Post('conversations/:id/new-consultation')
  @Permissions('whatsapp:conversation:update')
  newConsultation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: ChatVersionDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.startConsultation(id, input.version, user);
  }
  @Post('conversations/:id/read')
  @HttpCode(200)
  @Permissions('whatsapp:conversation:list')
  read(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: ReadChatDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.markRead(id, input.lastSeq, user);
  }
  @Get('conversations/:id/inquiry-prefill')
  @Permissions('whatsapp:inquiry:create', 'website:inquiry:create')
  prefill(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.prefill(id, user);
  }
  @Post('conversations/:id/inquiry')
  @Permissions('whatsapp:inquiry:create', 'website:inquiry:create')
  inquiry(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: CreateChatInquiryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.createInquiry(id, input, user);
  }
  @Post('conversations/:id/messages')
  @Permissions('whatsapp:message:send')
  send(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: SendTextDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.enqueue(id, input, user);
  }
  @Post('conversations/:id/messages/:messageId/reactions')
  @Permissions('whatsapp:message:send')
  react(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @Body() input: SendReactionDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.enqueue(
      id,
      { clientRequestId: input.clientRequestId, text: input.emoji },
      user,
      undefined,
      { targetMessageId: messageId, emoji: input.emoji },
    );
  }
  @Post('conversations/:id/messages/:messageId/retry')
  @Permissions('whatsapp:message:send')
  retry(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @Body() input: RetryMessageDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.retryMessage(
      id,
      messageId,
      input.clientRequestId,
      user,
    );
  }
  @Post('conversations/:id/messages/:messageId/confirm-failed')
  @HttpCode(200)
  @Permissions('whatsapp:message:send')
  confirmFailed(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.confirmFailed(id, messageId, user);
  }
  @Get('integration')
  @Permissions('whatsapp:integration:list')
  integration(@CurrentUser() user: AuthenticatedUser) {
    return this.service.integration(user);
  }
  @Put('integration/runtime')
  @Permissions('whatsapp:integration:manage')
  updateRuntime(
    @Body() input: UpdateIntegrationRuntimeDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.updateRuntime(input, user);
  }
  @Get('integration/failed-events')
  @Permissions('whatsapp:integration:list')
  failedEvents(
    @Query() query: PaginationQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.failedEvents(query, user);
  }
  @Post('integration/events/:id/retry')
  @HttpCode(200)
  @Permissions('whatsapp:integration:manage')
  retryEvent(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.retryEvent(id, user);
  }
}
