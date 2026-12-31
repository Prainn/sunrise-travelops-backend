import {
  Controller,
  Get,
  Put,
  Post,
  Delete,
  Body,
  Query,
  Param,
  ParseUUIDPipe,
  UseInterceptors,
  UploadedFile,
  Header,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiTags,
  ApiOperation,
  ApiQuery,
} from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import type { User } from './shared';
import type { InquiryDocumentFile } from '../inquiries/parse-inquiry-document';
import { limits } from './files';
import { Chat } from './chat.service';
import { Knowledge } from './knowledge.service';
import { Models } from './models.service';
import { Usage, usageFeatures } from './usage.service';
import { Forms } from './forms.service';
import { Imports } from './imports.service';
const batchBody = () =>
  ApiBody({
    schema: {
      type: 'object',
      required: ['items'],
      additionalProperties: false,
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          description: '条目编号不可重复',
          items: {
            type: 'object',
            required: ['id', 'version'],
            additionalProperties: false,
            properties: {
              id: { type: 'string', format: 'uuid' },
              version: { type: 'integer', minimum: 1 },
            },
          },
        },
      },
    },
  });
const options = {
  limits: { fileSize: limits.bytes, files: 1, fields: 0 },
  defParamCharset: 'utf8',
};
@ApiTags('独立站知识库与助手')
@ApiBearerAuth()
@Controller('website/assistant')
export class AssistantController {
  constructor(
    private chat: Chat,
    private knowledge: Knowledge,
    private models: Models,
    private usage: Usage,
    private forms: Forms,
    private imports: Imports,
  ) {}
  @Get('settings')
  @Permissions('website:ai-review:list')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '查看助手配置' })
  settings(@CurrentUser() u: User) {
    return this.models.view(u);
  }
  @Put('settings')
  @Permissions('website:ai-review:manage')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '修改助手配置' })
  @ApiBody({ schema: { type: 'object' } })
  saveSettings(@CurrentUser() u: User, @Body() b: unknown) {
    return this.models.save(u, b);
  }
  @Post('settings/check')
  @Permissions('website:ai-review:manage')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '检查模型连接' })
  @ApiBody({ schema: { type: 'object' } })
  check(@CurrentUser() u: User, @Body() b: unknown) {
    return this.models.check(u, b);
  }
  @Get('usage')
  @Permissions('website:ai-review:list')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '查看用量' })
  @ApiQuery({ name: 'feature', required: false, enum: [...usageFeatures] })
  @ApiQuery({
    name: 'features',
    required: false,
    description: '多个功能以英文逗号分隔，与 feature 互斥',
    example: 'assistant,knowledge',
  })
  stats(@CurrentUser() u: User, @Query() q: unknown) {
    return this.usage.list(u, q);
  }
  @Get('limits')
  @Permissions('website:knowledge:list')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '查看导入限制' })
  limits() {
    return limits;
  }
  @Get('entries')
  @Permissions('website:knowledge:list')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '查询知识' })
  @ApiQuery({ name: 'entryId', required: false, format: 'uuid' })
  entries(@CurrentUser() u: User, @Query() q: unknown) {
    return this.knowledge.list(u, q);
  }
  @Get('entries/:id/history')
  @Permissions('website:knowledge:list')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '查看知识修订' })
  history(@CurrentUser() u: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.knowledge.history(u, id);
  }
  @Post('entries')
  @Permissions('website:knowledge:edit')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '新增知识草稿' })
  @ApiBody({ schema: { type: 'object' } })
  createEntry(@CurrentUser() u: User, @Body() b: unknown) {
    return this.knowledge.create(u, b);
  }
  @Put('entries/:id')
  @Permissions('website:knowledge:edit')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '修改知识草稿' })
  @ApiBody({ schema: { type: 'object' } })
  editEntry(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.knowledge.change(u, id, 'edit', b);
  }
  @Post('entries/batch-submit')
  @Permissions('website:knowledge:edit')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '批量提交知识' })
  @batchBody()
  batchSubmit(@CurrentUser() u: User, @Body() b: unknown) {
    return this.knowledge.batch(u, 'submit', b);
  }
  @Post('entries/batch-approve')
  @Permissions('website:knowledge:review')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '批量审核知识' })
  @batchBody()
  batchApprove(@CurrentUser() u: User, @Body() b: unknown) {
    return this.knowledge.batch(u, 'approve', b);
  }
  @Post('entries/batch-publish')
  @Permissions('website:knowledge:publish')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '批量发布知识' })
  @batchBody()
  batchPublish(@CurrentUser() u: User, @Body() b: unknown) {
    return this.knowledge.batch(u, 'publish', b);
  }
  @Post('entries/:id/submit')
  @Permissions('website:knowledge:edit')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '提交知识' })
  @ApiBody({ schema: { type: 'object' } })
  submitEntry(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.knowledge.change(u, id, 'submit', b);
  }
  @Post('entries/:id/approve')
  @Permissions('website:knowledge:review')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '审核知识' })
  @ApiBody({ schema: { type: 'object' } })
  approveEntry(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.knowledge.change(u, id, 'approve', b);
  }
  @Post('entries/:id/return')
  @Permissions('website:knowledge:review')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '退回知识' })
  @ApiBody({ schema: { type: 'object' } })
  returnEntry(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.knowledge.change(u, id, 'return', b);
  }
  @Post('entries/:id/publish')
  @Permissions('website:knowledge:publish')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '发布知识' })
  @ApiBody({ schema: { type: 'object' } })
  publishEntry(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.knowledge.change(u, id, 'publish', b);
  }
  @Post('entries/:id/disable')
  @Permissions('website:knowledge:disable')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '停用知识' })
  @ApiBody({ schema: { type: 'object' } })
  disableEntry(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.knowledge.change(u, id, 'disable', b);
  }
  @Post('entries/:id/recheck')
  @Permissions('website:knowledge:review')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '复核知识' })
  @ApiBody({ schema: { type: 'object' } })
  recheckEntry(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.knowledge.change(u, id, 'recheck', b);
  }
  @Post('files')
  @Permissions('website:knowledge:import')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '上传知识资料' })
  @UseInterceptors(FileInterceptor('file', options))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  upload(@CurrentUser() u: User, @UploadedFile() file: InquiryDocumentFile) {
    return this.imports.upload(u, file);
  }
  @Get('files')
  @Permissions('website:knowledge:list')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '查看资料列表，另需导入、审核或下载权限之一' })
  files(@CurrentUser() u: User, @Query() q: unknown) {
    return this.imports.files(u, q);
  }
  @Get('files/:id/parts')
  @Permissions('website:knowledge:list')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '查看来源和候选，另需导入、审核或下载权限之一' })
  parts(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: unknown,
  ) {
    return this.imports.parts(u, id, q);
  }
  @Get('files/:id/download')
  @Permissions('website:knowledge:download')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '下载知识原件' })
  download(@Param('id', ParseUUIDPipe) id: string) {
    return this.imports.download(id);
  }
  @Delete('files/:id')
  @Permissions('website:knowledge:import', 'website:knowledge:disable')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '移除知识原件' })
  @ApiBody({ schema: { type: 'object' } })
  removeFile(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.imports.remove(u, id, b);
  }
  @Post('files/:id/extract')
  @Permissions('website:knowledge:import')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '提取候选' })
  @ApiBody({ schema: { type: 'object' } })
  extract(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.imports.extract(u, id, b);
  }
  @Post('files/:id/decisions')
  @Permissions('website:knowledge:review')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '处理候选' })
  @ApiBody({ schema: { type: 'object' } })
  decide(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.imports.decide(u, id, b);
  }
  @Post('files/:id/resources')
  @Permissions('website:knowledge:review', 'website:config:update')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '确认资源导入' })
  @ApiBody({ schema: { type: 'object' } })
  resources(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.imports.resources(u, id, b);
  }
  @Get('sessions')
  @Permissions('website:knowledge:use')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: '查询本人会话',
    description:
      '按标题和可见消息搜索。搜索时列表项的 searchSnippet 为首条匹配消息的脱敏片段，无片段时为 null。',
  })
  @ApiQuery({ name: 'keyword', required: false, type: String })
  @ApiQuery({ name: 'archived', required: false, enum: ['true', 'false'] })
  sessions(@CurrentUser() u: User, @Query() q: unknown) {
    return this.chat.list(u, q);
  }
  @Post('sessions')
  @Permissions('website:knowledge:use')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '新建普通会话或询盘会话' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        intake: {
          type: 'boolean',
          description: '开启独立询盘会话，不能续聊其他会话',
        },
        title: { type: 'string' },
        continued: { type: 'string', format: 'uuid' },
      },
    },
  })
  newSession(@CurrentUser() u: User, @Body() b: unknown) {
    return this.chat.create(u, b);
  }
  @Get('sessions/:id')
  @Permissions('website:knowledge:use')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '查看会话' })
  detail(@CurrentUser() u: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.chat.detail(u, id);
  }
  @Get('sessions/:id/turns/:turn/record')
  @Permissions(
    'website:knowledge:use',
    'website:itinerary:create',
    'website:inquiry:list',
  )
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '查看本人本轮录入记录（仅开发环境）' })
  @ApiQuery({ name: 'attempt', required: true, type: Number })
  intakeRecord(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('turn', ParseUUIDPipe) turn: string,
    @Query() input: unknown,
  ) {
    return this.forms.record(u, id, turn, input);
  }
  @Put('sessions/:id')
  @Permissions('website:knowledge:use')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '修改会话' })
  @ApiBody({ schema: { type: 'object' } })
  editSession(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.chat.edit(u, id, b);
  }
  @Delete('sessions/:id')
  @Permissions('website:knowledge:use')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '删除会话' })
  @ApiBody({ schema: { type: 'object' } })
  removeSession(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.chat.remove(u, id, b);
  }
  @Post('sessions/:id/turns')
  @Permissions('website:knowledge:use')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '发送助手消息' })
  @ApiBody({ schema: { type: 'object' } })
  send(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.chat.send(u, id, b);
  }
  @Post('sessions/:id/turns/:turn/stop')
  @Permissions('website:knowledge:use')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '停止等待' })
  stop(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('turn', ParseUUIDPipe) turn: string,
  ) {
    return this.chat.stop(u, id, turn);
  }
  @Put('sessions/:id/turns/:turn/feedback')
  @Permissions('website:knowledge:use')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '反馈助手回答' })
  @ApiBody({ schema: { type: 'object' } })
  feedback(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('turn', ParseUUIDPipe) turn: string,
    @Body() b: unknown,
  ) {
    return this.chat.feedback(u, id, turn, b);
  }
  @Post('forms')
  @Permissions(
    'website:knowledge:use',
    'website:itinerary:create',
    'website:inquiry:list',
  )
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '从客户资料或所选消息核对询盘和每日城市' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['requestId', 'sessionId'],
      description:
        '新建询盘会话单选 question 或 source；普通会话从 messages 提取。',
      additionalProperties: false,
      properties: {
        requestId: { type: 'string', format: 'uuid' },
        sessionId: { type: 'string', format: 'uuid' },
        question: { type: 'string', maxLength: 20000 },
        asOriginal: { type: 'boolean', description: '将输入全文作为客户原话' },
        messages: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          uniqueItems: true,
          description:
            '当前会话中的普通对话，按轮次排序。同一轮可分别选择提问和有效回复。',
          items: {
            type: 'object',
            required: ['turnId', 'role'],
            additionalProperties: false,
            properties: {
              turnId: { type: 'string', format: 'uuid' },
              role: { type: 'string', enum: ['user', 'assistant'] },
            },
          },
        },
        ownerId: { type: 'string', format: 'uuid' },
        inquiryId: { type: 'string', format: 'uuid' },
        source: {
          type: 'object',
          description: '明确关联的邮件或 WhatsApp 会话',
        },
      },
    },
  })
  start(@CurrentUser() u: User, @Body() b: unknown) {
    return this.forms.start(u, b);
  }
  @Get('forms/:id')
  @Permissions('website:knowledge:use')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: '查询建单结果',
    description: '回复失效时返回 invalidated，隐藏表单，允许取消。',
  })
  getForm(@CurrentUser() u: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.forms.get(u, id);
  }
  @Put('forms/:id')
  @Permissions('website:knowledge:use')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '处理建单任务' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['action', 'version'],
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['correct', 'cancel', 'move'] },
        version: { type: 'integer', minimum: 1 },
        requestId: {
          type: 'string',
          format: 'uuid',
          description: '更正时必填',
        },
        sessionId: {
          type: 'string',
          format: 'uuid',
          description: '移交时必填',
        },
        note: {
          type: 'string',
          minLength: 1,
          maxLength: 20000,
          description: '补充说明，和表单修改至少提交一项',
        },
        patch: {
          type: 'object',
          description: '修改询盘、标题或每日城市。同轮手改的字段优先。',
          properties: {
            days: {
              type: 'array',
              maxItems: 365,
              description: '按服务日序号提交城市，省略的城市保持原值。',
              items: {
                type: 'object',
                required: ['number'],
                additionalProperties: false,
                properties: {
                  number: { type: 'integer', minimum: 1, maximum: 365 },
                  depart: { type: 'string', maxLength: 150 },
                  via: {
                    type: 'array',
                    maxItems: 365,
                    items: { type: 'string', maxLength: 150 },
                  },
                  end: { type: 'string', maxLength: 150 },
                  overnight: { type: 'string', maxLength: 150 },
                },
              },
            },
          },
        },
      },
    },
  })
  changeForm(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.forms.change(u, id, b);
  }
  @Post('forms/:id/confirm')
  @Permissions(
    'website:knowledge:use',
    'website:itinerary:create',
    'website:inquiry:list',
  )
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '确认询盘并按服务日和城市创建行程草稿' })
  @ApiBody({ schema: { type: 'object' } })
  confirm(
    @CurrentUser() u: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.forms.confirm(u, id, b);
  }
}
