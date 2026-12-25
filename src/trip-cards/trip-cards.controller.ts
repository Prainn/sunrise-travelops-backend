import { MeterFeature } from '../ai-review/call-meter';
import {
  Body,
  Controller,
  Post,
  Get,
  Put,
  Query,
  Param,
  Header,
  HttpCode,
  ParseUUIDPipe,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { ApiTags, ApiBearerAuth, ApiConsumes } from '@nestjs/swagger';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import {
  imageFile,
  managementImageUploadOptions,
} from '../media/media.controller';
import {
  ManualCard,
  UpdateManualCard,
  SelectCard,
  CardList,
  SaveCard,
  CardVersion,
  GenerateCard,
  VerifyGuest,
  ReadGuest,
  ReadGuestImage,
  CardImages,
  ChangeCityImages,
  ChangeVisitImages,
} from './card.dto';
import { TripCardsService } from './trip-cards.service';
const CardImageUpload = FileInterceptor('file', {
  limits: {
    ...managementImageUploadOptions.limits,
    fields: 3,
    fieldSize: 100,
  },
});

@ApiTags('Trip Cards')
@ApiBearerAuth()
@Controller('website/trip-cards')
export class TripCardsController {
  constructor(private service: TripCardsService) {}
  @Post('images')
  @Permissions('website:config:update')
  @UseInterceptors(FileInterceptor('file', managementImageUploadOptions))
  @ApiConsumes('multipart/form-data')
  upload(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.upload(imageFile(file), u);
  }
  @Post('images/urls')
  @HttpCode(200)
  @Permissions('website:config:list')
  images(@Body() b: CardImages, @CurrentUser() u: AuthenticatedUser) {
    return this.service.photos(b.ids, u);
  }
  @Post(':id/city-images')
  @HttpCode(200)
  @Permissions('website:itinerary:update')
  @UseInterceptors(CardImageUpload)
  @ApiConsumes('multipart/form-data')
  changeCityImages(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: ChangeCityImages,
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.changeImages(id, 'city', input.cityId, input, file, u);
  }
  @Post(':id/visit-images')
  @HttpCode(200)
  @Permissions('website:itinerary:update')
  @UseInterceptors(CardImageUpload)
  @ApiConsumes('multipart/form-data')
  changeVisitImages(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: ChangeVisitImages,
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.changeImages(
      id,
      'visit',
      input.eventId,
      input,
      file,
      u,
    );
  }
  @Post('inquiries/:id/select')
  @HttpCode(200)
  @Permissions('website:itinerary:confirm')
  select(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: SelectCard,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.select(id, b, u);
  }
  @Get()
  @Permissions('website:itinerary:list')
  list(@Query() q: CardList, @CurrentUser() u: AuthenticatedUser) {
    return this.service.list(q, u);
  }
  @Get('manual-options')
  @Permissions('website:itinerary:create')
  manualOptions(@CurrentUser() u: AuthenticatedUser) {
    return this.service.manualOptions(u);
  }
  @Get('manual-options/:cityId')
  @Permissions('website:itinerary:create')
  manualResources(
    @Param('cityId', ParseUUIDPipe) id: string,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.manualResources(id, u);
  }
  @Post()
  @Permissions('website:itinerary:create')
  createManual(@Body() input: ManualCard, @CurrentUser() u: AuthenticatedUser) {
    return this.service.createManual(input, u);
  }
  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @Permissions('website:itinerary:list')
  detail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.detail(id, u);
  }
  @Get(':id/images/:imageKey')
  @Permissions('website:itinerary:list')
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  previewImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('imageKey', ParseUUIDPipe) imageKey: string,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.previewImage(id, imageKey, u);
  }
  @Get(':id/manual')
  @Header('Cache-Control', 'no-store')
  @Permissions('website:itinerary:update')
  manualRecord(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.manualRecord(id, u);
  }
  @Put(':id/manual')
  @Permissions('website:itinerary:update')
  updateManual(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: UpdateManualCard,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.updateManual(id, input, u);
  }
  @Put(':id')
  @Header('Cache-Control', 'no-store')
  @Permissions('website:itinerary:update')
  save(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: SaveCard,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.save(id, b, u);
  }
  @MeterFeature('tripCard')
  @Post(':id/generate')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Permissions('website:itinerary:update')
  generate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: GenerateCard,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.generate(id, b, u);
  }
  @MeterFeature('tripCard')
  @Post(':id/publish')
  @HttpCode(202)
  @Permissions('website:itinerary:confirm')
  publish(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: CardVersion,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.publish(id, b.version, u);
  }
  @Post(':id/revoke')
  @HttpCode(200)
  @Permissions('website:itinerary:confirm')
  revoke(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: CardVersion,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.service.revoke(id, b.version, u);
  }
}
@ApiTags('My Trip')
@Controller('my-trip')
export class GuestTripController {
  constructor(private service: TripCardsService) {}
  @Public()
  @Post('verify')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  verify(@Body() b: VerifyGuest) {
    return this.service.guest(b);
  }
  @Public()
  @Post('image')
  @HttpCode(200)
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  image(@Body() b: ReadGuestImage) {
    return this.service.guestImage(b);
  }
  @Public()
  @Post('read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  read(@Body() b: ReadGuest) {
    return this.service.guest(b);
  }
}
