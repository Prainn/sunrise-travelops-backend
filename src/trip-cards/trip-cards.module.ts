import { Module } from '@nestjs/common';
import { WebsiteModule } from '../website/website.module';
import { MediaModule } from '../media/media.module';
import { ReviewModule } from '../ai-review/review.module';
import { FeishuModule } from '../feishu/feishu.module';
import {
  TripCardsController,
  GuestTripController,
} from './trip-cards.controller';
import { TripCardsService } from './trip-cards.service';
import { CardReminders } from './card-reminders';
import { CardAI } from './card-ai';
@Module({
  imports: [WebsiteModule, MediaModule, ReviewModule, FeishuModule],
  controllers: [TripCardsController, GuestTripController],
  providers: [TripCardsService, CardReminders, CardAI],
})
export class TripCardsModule {}
