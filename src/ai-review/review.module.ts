import { Models } from '../assistant/models.service';
import { Knowledge } from '../assistant/knowledge.service';
import { Chat } from '../assistant/chat.service';
import { IntakeRecords } from '../assistant/intake-records';
import { Forms } from '../assistant/forms.service';
import { Retrieval } from '../assistant/retrieval';
import { Imports } from '../assistant/imports.service';
import { Usage } from '../assistant/usage.service';
import { AssistantController } from '../assistant/assistant.controller';
import { WhatsappAssistantController } from './whatsapp-assistant.controller';
import { ConversationAssistant } from './conversation-assistant.service';
import { AuthModule } from '../auth/auth.module';
import { ReviewSocket } from './review-socket';
import { Module } from '@nestjs/common';
import { WebsiteModule } from '../website/website.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { MailModule } from '../mail/mail.module';
import { MediaModule } from '../media/media.module';
import { ReviewService } from './review.service';
import { ReviewSettings } from './review-settings.service';
import { ReviewMaterials } from './review-materials';
import { ReviewController } from './review.controller';
import { LanguageService } from './language.service';
import { DeepSeek } from './deepseek';
@Module({
  imports: [AuthModule, WebsiteModule, MailModule, WhatsappModule, MediaModule],
  exports: [DeepSeek, ReviewSettings],
  controllers: [
    AssistantController,
    ReviewController,
    WhatsappAssistantController,
  ],
  providers: [
    Models,
    Knowledge,
    Chat,
    Forms,
    IntakeRecords,
    Retrieval,
    Imports,
    Usage,
    ConversationAssistant,
    LanguageService,
    ReviewMaterials,
    ReviewSettings,
    ReviewService,
    DeepSeek,
    ReviewSocket,
  ],
})
export class ReviewModule {}
