import { VehicleGalleryController } from './vehicle-gallery.controller';
import { Module } from '@nestjs/common';
import { MediaConfig } from './media.config';
import { MediaStorage } from './media.storage';
import { MediaService } from './media.service';
import { MediaController } from './media.controller';
import { WhatsappDocuments } from './media.whatsapp-documents';
import { WhatsappDocumentArchive } from './media.document-archive';
@Module({
  controllers: [MediaController, VehicleGalleryController],
  providers: [
    MediaConfig,
    MediaStorage,
    MediaService,
    WhatsappDocuments,
    WhatsappDocumentArchive,
  ],
  exports: [
    MediaConfig,
    MediaStorage,
    MediaService,
    WhatsappDocuments,
    WhatsappDocumentArchive,
  ],
})
export class MediaModule {}
