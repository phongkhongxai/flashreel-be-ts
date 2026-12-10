import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsBoolean, IsString, Matches, MaxLength } from 'class-validator';
import { AccessGuard } from '../auth/access.guard.js';
import { AdminGuard } from '../auth/admin.guard.js';
import { maxSoundBytes, SoundsService } from './sounds.service.js';

class AddSoundDto {
  @IsString()
  @Matches(/\S/)
  @MaxLength(100)
  title!: string;
}

class UpdateSoundDto {
  @IsBoolean()
  enabled!: boolean;
}

@Controller('sounds')
@UseGuards(AccessGuard)
export class SoundsController {
  constructor(private readonly sounds: SoundsService) {}

  @Get()
  async list(@Query('q') q?: string, @Query('cursor') cursor?: string) {
    return { code: 1000, result: await this.sounds.list(false, q, cursor) };
  }

  @Get(':id/preview')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  preview(@Param('id') id: string) {
    return this.sounds.preview(id);
  }
}

@Controller('admin/sounds')
@UseGuards(AccessGuard, AdminGuard)
export class AdminSoundsController {
  constructor(private readonly sounds: SoundsService) {}

  @Get()
  async list(@Query('q') q?: string, @Query('cursor') cursor?: string) {
    return { code: 1000, result: await this.sounds.list(true, q, cursor) };
  }

  @Post()
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: maxSoundBytes } }),
  )
  async add(
    @Body() body: AddSoundDto,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return { code: 1000, result: await this.sounds.add(body.title, file) };
  }

  @Patch(':id')
  async update(@Param('id') id: string, @Body() body: UpdateSoundDto) {
    return { code: 1000, result: await this.sounds.update(id, body.enabled) };
  }

  @Get(':id/preview')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  preview(@Param('id') id: string) {
    return this.sounds.preview(id, true);
  }
}
