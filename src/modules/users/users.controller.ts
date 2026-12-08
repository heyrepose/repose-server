import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { randomUUID } from 'crypto';
import type { Request, Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { REFRESH_COOKIE, clearCookieOptions } from '../auth/refresh-cookie.util';
import { ListSellerListingsDto } from '../listings/dto/listings.dto';
import { ListingsService } from '../listings/listings.service';
import {
  IMAGE_STORAGE,
  ImageStorageProvider,
} from '../listings/storage/image-storage.interface';
import { FcmTokenDto } from './dto/fcm-token.dto';
import { DeleteAccountDto, UpdateProfileDto } from './dto/update-profile.dto';
import { UsersService } from './users.service';

@ApiTags('users')
@Controller('users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly listings: ListingsService,
    @Inject(IMAGE_STORAGE) private readonly images: ImageStorageProvider,
  ) {}

  @ApiBearerAuth()
  @Get('me')
  getMe(@CurrentUser('id') userId: string) {
    return this.users.getMe(userId);
  }

  @ApiBearerAuth()
  @Get('me/listings')
  listMyListings(
    @CurrentUser('id') userId: string,
    @Query() query: ListSellerListingsDto,
  ) {
    return this.listings.listOwn(userId, query);
  }

  @ApiBearerAuth()
  @Patch('me')
  updateMe(@CurrentUser('id') userId: string, @Body() dto: UpdateProfileDto) {
    return this.users.updateMe(userId, dto);
  }

  @ApiBearerAuth()
  @Throttle({ default: { limit: 20, ttl: 3_600_000 } })
  @Post('me/avatar/upload-url')
  createAvatarUploadUrl(@CurrentUser('id') userId: string) {
    const signed = this.images.createSignedUpload(
      `avatars/${userId}`,
      randomUUID(),
    );
    return {
      uploadUrl: signed.uploadUrl,
      signature: signed.signature,
      timestamp: signed.timestamp,
      apiKey: signed.apiKey,
      folder: signed.folder,
      publicId: signed.publicId,
      allowedFormats: signed.allowedFormats,
    };
  }

  @ApiBearerAuth()
  @Throttle({ default: { limit: 3, ttl: 3_600_000 } })
  @Get('me/export')
  exportMe(@CurrentUser('id') userId: string) {
    return this.users.exportData(userId);
  }

  @ApiBearerAuth()
  @Throttle({ default: { limit: 5, ttl: 3_600_000 } })
  @Delete('me')
  @HttpCode(204)
  async deleteMe(
    @CurrentUser('id') userId: string,
    @Body() dto: DeleteAccountDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.users.deleteAccount(userId, dto);
    res.clearCookie(REFRESH_COOKIE, clearCookieOptions(req, process.env.NODE_ENV === 'production'));
  }

  @ApiBearerAuth()
  @Post('me/fcm-token')
  @HttpCode(204)
  async addFcmToken(
    @CurrentUser('id') userId: string,
    @Body() dto: FcmTokenDto,
  ): Promise<void> {
    await this.users.addFcmToken(userId, dto.token);
  }

  @ApiBearerAuth()
  @Delete('me/fcm-token')
  @HttpCode(204)
  async removeFcmToken(
    @CurrentUser('id') userId: string,
    @Body() dto: FcmTokenDto,
  ): Promise<void> {
    await this.users.removeFcmToken(userId, dto.token);
  }

  @Public()
  @Get('by-username/:username')
  getByUsername(@Param('username') username: string) {
    return this.users.getByUsername(username);
  }

  @Public()
  @Get(':id/listings')
  listSellerListings(
    @Param('id') id: string,
    @Query() query: ListSellerListingsDto,
  ) {
    return this.listings.listBySeller(id, query);
  }

  @Public()
  @Get(':id/reviews')
  listReviews(
    @Param('id') id: string,
    @Query() query: ListSellerListingsDto,
  ) {
    return this.users.listReviews(id, {
      cursor: query.cursor,
      limit: query.limit,
    });
  }

  @Public()
  @Get(':id')
  getPublicProfile(@Param('id') id: string) {
    return this.users.getPublicProfile(id);
  }
}
