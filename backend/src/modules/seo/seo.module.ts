import { Module } from '@nestjs/common';
import { SeoController } from './seo.controller';
import { IndexNowService } from './indexnow.service';

// IndexNowService is exported so RoomsModule can ping on publish. It is dormant
// until INDEXNOW_KEY is set, so importing it costs nothing until then.
@Module({
  controllers: [SeoController],
  providers: [IndexNowService],
  exports: [IndexNowService],
})
export class SeoModule {}
