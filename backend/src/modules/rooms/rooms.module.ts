import { Module } from '@nestjs/common';
import { RoomsController } from './rooms.controller';
import { RoomsService } from './rooms.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { AlertsModule } from '../alerts/alerts.module';
import { ReferralsModule } from '../referrals/referrals.module';
import { SeoModule } from '../seo/seo.module';

@Module({
  // Marking a room let closes every open application, and those tenants are
  // emailed to tell them why — so this module needs the notifications service.
  // SeoModule provides IndexNowService, pinged when a room goes live.
  imports: [NotificationsModule, AlertsModule, ReferralsModule, SeoModule],
  controllers: [RoomsController],
  providers: [RoomsService],
  // Exported so PropertiesService.relistAll can call the one relist rule.
  exports: [RoomsService],
})
export class RoomsModule {}
