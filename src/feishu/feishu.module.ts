import { NotificationSettingsModule } from '../notifications/notification-settings.module';
import { GuestReplyRemindersService } from '../notifications/guest-reply-reminders.service';
import { NotificationDigestsService } from '../notifications/notification-digests.service';
import { Module } from '@nestjs/common';
import { FeishuService } from './feishu.service';

@Module({
  imports: [NotificationSettingsModule],
  providers: [
    FeishuService,
    NotificationDigestsService,
    GuestReplyRemindersService,
  ],
  exports: [FeishuService],
})
export class FeishuModule {}
