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
  controllers: [ReviewController, WhatsappAssistantController],
  providers: [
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
