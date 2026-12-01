import { Module } from '@nestjs/common';
import { WebsiteModule } from '../website/website.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { MailModule } from '../mail/mail.module';
import { MediaModule } from '../media/media.module';
import { ReviewService } from './review.service';
import { ReviewSettings } from './review-settings.service';
import { ReviewMaterials } from './review-materials';
import { ReviewController } from './review.controller';
import { DeepSeek } from './deepseek';
@Module({
  imports: [WebsiteModule, MailModule, WhatsappModule, MediaModule],
  controllers: [ReviewController],
  providers: [ReviewMaterials, ReviewSettings, ReviewService, DeepSeek],
})
export class ReviewModule {}
