import { BatchUpload, checkBatch } from '../common/batch-upload';
import {
  BusinessCandidateQuery,
  LinkBusinessDto,
} from '../website/inbox-business-links';
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  StreamableFile,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { MAX_DOCUMENT_BYTES } from '../media/media.document-format';
import { AssignChatDto, CreateChatInquiryDto } from '../whatsapp/whatsapp.dto';
import {
  AttachVehiclePdfDto,
  ComposeMailDto,
  DeleteLocalMailDto,
  BlockSenderDto,
  MailBlacklistQuery,
  MailCustomerNotesDto,
  MailDetailQuery,
  MailListQuery,
  MailBodyQuery,
  MailVersionDto,
  SaveMailDraftDto,
  SendMailDto,
  SetMailArchiveDto,
  UpdateMailRuntimeDto,
  ReadMailDto,
} from './mail.dto';
import { mailSearchMatches, mailDetailMessages } from './mail-detail';
import { MailService } from './mail.service';
import { MailReplies } from './mail.replies';
import { MailRuntime } from './mail-runtime.service';

@ApiTags('独立站邮件收件箱')
@ApiBearerAuth()
@Controller('mail')
export class MailController {
  constructor(
    private readonly mail: MailService,
    private readonly replies: MailReplies,
    private readonly runtime: MailRuntime,
  ) {}
  @Get('integration')
  @Header('Cache-Control', 'private, no-store')
  @Permissions('whatsapp:integration:list')
  integration(@CurrentUser() user: AuthenticatedUser) {
    return this.runtime.integration(user);
  }
  @Put('integration/runtime')
  @Permissions('whatsapp:integration:manage')
  updateRuntime(
    @Body() input: UpdateMailRuntimeDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.runtime.update(input, user);
  }
  @Get('summary')
  @Permissions('mail:thread:list')
  summary(@CurrentUser() user: AuthenticatedUser) {
    return this.mail.unread(user);
  }
  @Get('mailboxes')
  @Permissions('mail:thread:list')
  mailboxes(@CurrentUser() user: AuthenticatedUser) {
    return this.mail.mailboxes(user);
  }
  @Get('blacklist')
  @Permissions('mail:message:delete')
  blacklist(
    @Query() q: MailBlacklistQuery,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.mail.blacklist(q, user);
  }
  @Delete('blacklist/:id')
  @Permissions('mail:message:delete')
  unblockSender(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.mail.unblockSender(id, user);
  }
  @Post('threads/:id/messages/:source/block')
  @Permissions('mail:message:delete')
  blockSender(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('source', ParseUUIDPipe) source: string,
    @Body() body: BlockSenderDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.mail.blockSender(id, source, body, user);
  }
  @Get('threads')
  @Header('Cache-Control', 'private, no-store')
  @Permissions('mail:thread:list')
  list(@Query() query: MailListQuery, @CurrentUser() user: AuthenticatedUser) {
    return this.mail.list(query, user);
  }
  @Get('threads/:id/business-links/candidates')
  @Permissions('mail:thread:update', 'website:inquiry:list')
  candidates(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: BusinessCandidateQuery,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.mail.businessCandidates(id, q, u);
  }
  @Put('threads/:id/business-links')
  @Permissions('mail:thread:update', 'website:inquiry:list')
  linkBusiness(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: LinkBusinessDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.mail.linkBusiness(id, input, u);
  }
  @Get('threads/:id')
  @Header('Cache-Control', 'private, no-store')
  @Permissions('mail:thread:list')
  async detail(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: MailDetailQuery,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const detail = await this.mail.detail(id, user);
    return {
      ...detail,
      searchMatches: mailSearchMatches(detail.messages, query.keyword),
      messages: mailDetailMessages(detail.messages),
    };
  }
  @Get('threads/:id/messages/:source/body')
  @Header('Cache-Control', 'private, no-store')
  @Permissions('mail:thread:list')
  messageBody(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('source', ParseUUIDPipe) source: string,
    @Query() query: MailBodyQuery,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.mail.messageBody(id, source, query, user);
  }
  @Put('threads/:id/archive')
  @Permissions('mail:thread:update')
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: SetMailArchiveDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.mail.setArchived(id, input, user);
  }
  @Post('threads/:id/read')
  @Permissions('mail:thread:list')
  read(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: ReadMailDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.mail.markRead(id, input.messageIds, user);
  }
  @Get('owners')
  @Permissions('mail:thread:assign')
  owners(@CurrentUser() user: AuthenticatedUser) {
    return this.mail.owners(user);
  }
  @Post('threads/:id/assign')
  @Permissions('mail:thread:assign')
  assign(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: AssignChatDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.mail.assign(id, input, user);
  }
  @Delete('threads/:id/messages/:source')
  @Permissions('mail:message:delete')
  deleteMessage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('source', ParseUUIDPipe) source: string,
    @Body() input: DeleteLocalMailDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.mail.deleteMessage(id, source, input, user);
  }
  @Get('threads/:id/messages/:source/customer-notes')
  @Permissions('mail:thread:list')
  customerNotes(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('source', ParseUUIDPipe) source: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.mail.customerNotes(id, source, user);
  }
  @Put('threads/:id/messages/:source/customer-notes')
  @Permissions('mail:thread:update')
  saveCustomerNotes(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('source', ParseUUIDPipe) source: string,
    @Body() input: MailCustomerNotesDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.mail.saveCustomerNotes(id, source, input, user);
  }
  @Post('threads/:id/messages/:source/inquiry')
  @Permissions('mail:inquiry:create', 'website:inquiry:create')
  inquiry(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('source', ParseUUIDPipe) source: string,
    @Body() input: CreateChatInquiryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.mail.createInquiry(id, source, input, user);
  }
  @Post('drafts')
  @Permissions('mail:thread:list', 'mail:message:send')
  compose(
    @Body() input: ComposeMailDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.replies.compose(input, user);
  }
  @Post('threads/:id/messages/:source/reply')
  @Permissions('mail:message:send')
  open(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('source', ParseUUIDPipe) source: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.replies.open(id, source, user);
  }
  @Put('threads/:id/drafts/:draft')
  @Permissions('mail:message:send')
  save(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('draft', ParseUUIDPipe) draft: string,
    @Body() input: SaveMailDraftDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.replies.save(id, draft, input, user);
  }
  @Delete('threads/:id/drafts/:draft')
  @Permissions('mail:message:send')
  discard(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('draft', ParseUUIDPipe) draft: string,
    @Body() input: MailVersionDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.replies.discard(id, draft, input, user);
  }
  @Post('threads/:id/drafts/:draft/vehicle-pdf')
  @Permissions('mail:message:send', 'website:config:list')
  attachVehicle(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('draft', ParseUUIDPipe) draft: string,
    @Body() input: AttachVehiclePdfDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.replies.attachVehicle(id, draft, input, user);
  }
  @Post('threads/:id/drafts/:draft/attachments/batch')
  @Permissions('mail:message:send')
  @BatchUpload()
  attachBatch(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('draft', ParseUUIDPipe) draft: string,
    @UploadedFiles() files: Express.Multer.File[],
    @CurrentUser() user: AuthenticatedUser,
  ) {
    checkBatch(files);
    return this.replies.attachMany(id, draft, files, user);
  }
  @Post('threads/:id/drafts/:draft/attachments')
  @Permissions('mail:message:send')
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
  attach(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('draft', ParseUUIDPipe) draft: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.replies.attach(id, draft, file, user);
  }
  @Delete('threads/:id/drafts/:draft/attachments/:file')
  @Permissions('mail:message:send')
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('draft', ParseUUIDPipe) draft: string,
    @Param('file', ParseUUIDPipe) file: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.replies.remove(id, draft, file, user);
  }
  @Post('threads/:id/drafts/:draft/send')
  @Permissions('mail:message:send')
  send(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('draft', ParseUUIDPipe) draft: string,
    @Body() input: SendMailDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.replies.send(id, draft, input, user);
  }
  @Get('threads/:id/attachments/:file/download')
  @Permissions('mail:thread:list')
  @Header('Cache-Control', 'private, no-store')
  download(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('file', ParseUUIDPipe) file: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.mail.download(id, file, user);
  }
  @Get('threads/:id/attachments/:file/image-preview')
  @Permissions('mail:thread:list')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiProduces('image/webp')
  async imagePreview(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('file', ParseUUIDPipe) file: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query('size') size = 'thumbnail',
  ) {
    const image = await this.mail.imagePreview(id, file, size, user);
    return new StreamableFile(image, {
      type: 'image/webp',
      length: image.length,
    });
  }
}
