import { MeterFeature } from './call-meter';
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
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ConversationAssistant } from './conversation-assistant.service';
import { SuggestionDto, SuggestionPreferenceDto } from './review.dto';

@ApiTags('WhatsApp 会话辅助')
@ApiBearerAuth()
@Controller('whatsapp')
export class WhatsappAssistantController {
  constructor(private readonly assistant: ConversationAssistant) {}
  @Get('assistant')
  @Header('Cache-Control', 'private, no-store')
  @Permissions('whatsapp:conversation:list')
  preferences(@CurrentUser() u: AuthenticatedUser) {
    return this.assistant.preferences(u);
  }
  @Put('assistant')
  @Permissions('whatsapp:message:send')
  preference(
    @Body() body: SuggestionPreferenceDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.assistant.savePreference(body.enabled, u);
  }
  @MeterFeature('suggestion')
  @Post('conversations/:id/suggestion')
  @HttpCode(200)
  @Permissions('whatsapp:message:send')
  suggest(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SuggestionDto,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.assistant.suggest(id, body.draft, u);
  }
  @MeterFeature('translation')
  @Post('conversations/:id/messages/:messageId/translation')
  @HttpCode(200)
  @Permissions('whatsapp:conversation:list')
  translate(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.assistant.translate(id, messageId, u);
  }
}
