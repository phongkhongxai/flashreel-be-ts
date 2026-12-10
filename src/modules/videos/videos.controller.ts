import {
  Controller,
  Body,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UseGuards,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
} from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import {
  AccessGuard,
  type AuthenticatedRequest,
} from '../auth/access.guard.js';
import { VideoStatus } from '@prisma/client';
import { AuthError } from '../auth/auth-error.js';
import { VideosService } from './videos.service.js';
import { OptionalAccessGuard } from '../auth/optional-access.guard.js';
import type { Response } from 'express';
import type { SoundMix } from './sounds.service.js';
class SoundMixDto {
  @IsOptional() @IsUUID()
  soundId?: string;

  @IsOptional() @Matches(/^(?:100|[1-9]?\d)$/)
  originalVolume?: string;

  @IsOptional() @Matches(/^(?:100|[1-9]?\d)$/)
  musicVolume?: string;
}

const soundMixFields = {
  soundId: { type: 'string', format: 'uuid' },
  originalVolume: { type: 'string', example: '100', description: 'Original audio percent from 0 to 100' },
  musicVolume: { type: 'string', example: '35', description: 'Added music percent from 0 to 100' },
};

function soundMix(dto: SoundMixDto): SoundMix | undefined {
  if (dto.soundId) return {
    soundId: dto.soundId,
    originalVolume: Number(dto.originalVolume ?? 100),
    musicVolume: Number(dto.musicVolume ?? 35),
  };
  if (dto.originalVolume != null || dto.musicVolume != null)
    throw new AuthError(2003, 'Select a sound before changing the audio mix', 400);
}

class PublishDto extends SoundMixDto {
  @ApiProperty({ maxLength: 60 })
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  title!: string;
}
class ResubmitDto extends SoundMixDto {
  @ApiProperty({ maxLength: 60, required: false })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  title?: string;
}
import { pagination } from './pagination.js';
@Controller('videos')
export class VideosController {
  constructor(private readonly videos: VideosService) {}
  @Post()
  @HttpCode(200)
  @UseGuards(AccessGuard)
  @ApiBearerAuth('access-token')
  @UseInterceptors(
    FileInterceptor('videoFile', { limits: { fileSize: 300 * 1024 * 1024 } }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['title', 'videoFile'],
      properties: {
        title: { type: 'string', maxLength: 60 },
        videoFile: { type: 'string', format: 'binary' },
        ...soundMixFields,
      },
    },
  })
  async publish(
    @Req() req: AuthenticatedRequest,
    @Body() dto: PublishDto,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return {
      code: 1000,
      result: await this.videos.publish(req.principal.sub, dto.title, file, soundMix(dto)),
    };
  }
  @Post(':id/resubmit')
  @HttpCode(200)
  @UseGuards(AccessGuard)
  @ApiBearerAuth('access-token')
  @UseInterceptors(
    FileInterceptor('videoFile', { limits: { fileSize: 300 * 1024 * 1024 } }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: 60 },
        videoFile: { type: 'string', format: 'binary' },
        ...soundMixFields,
      },
    },
  })
  async resubmit(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() dto: ResubmitDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    const mix = soundMix(dto);
    if (mix && !file?.size)
      throw new AuthError(2003, 'Choose a replacement video before adding a sound', 400);
    return {
      code: 1000,
      result: await this.videos.resubmit(
        req.principal.sub,
        id,
        dto.title,
        file,
        mix,
      ),
    };
  }
  @Get('feed/cursor')
  async feedCursor(
    @Query('cursor') cursor?: string,
    @Query('size') size?: string,
  ) {
    return {
      code: 1000,
      result: await this.videos.feedCursor(
        cursor,
        pagination(undefined, size).size,
      ),
    };
  }
  @Get('latest/cursor')
  async latestCursor(
    @Query('cursor') cursor?: string,
    @Query('size') size?: string,
  ) {
    return {
      code: 1000,
      result: await this.videos.latestCursor(
        cursor,
        pagination(undefined, size).size,
      ),
    };
  }
  @Get('my/cursor')
  @UseGuards(AccessGuard)
  @ApiBearerAuth('access-token')
  async mineCursor(
    @Req() req: AuthenticatedRequest,
    @Query('status') status?: VideoStatus,
    @Query('cursor') cursor?: string,
    @Query('size') size?: string,
  ) {
    if (status && !Object.values(VideoStatus).includes(status))
      throw new AuthError(1001, 'Uncategorized error', 400);
    return {
      code: 1000,
      result: await this.videos.mineCursor(
        req.principal.sub,
        status,
        cursor,
        pagination(undefined, size).size,
      ),
    };
  }
  @Get('users/:userId/cursor')
  async userVideosCursor(
    @Param('userId') userId: string,
    @Query('cursor') cursor?: string,
    @Query('size') size?: string,
  ) {
    return {
      code: 1000,
      result: await this.videos.userVideosCursor(
        userId,
        cursor,
        pagination(undefined, size).size,
      ),
    };
  }
  @Get('feed') async feed(
    @Query('page') page?: string,
    @Query('size') size?: string,
  ) {
    const p = pagination(page, size);
    return { code: 1000, result: await this.videos.feed(p.page, p.size) };
  }
  @Get('my')
  @UseGuards(AccessGuard)
  @ApiBearerAuth('access-token')
  async mine(
    @Req() req: AuthenticatedRequest,
    @Query('status') status?: VideoStatus,
    @Query('page') page?: string,
    @Query('size') size?: string,
  ) {
    if (status && !Object.values(VideoStatus).includes(status))
      throw new AuthError(1001, 'Uncategorized error', 400);
    const p = pagination(page, size);
    return {
      code: 1000,
      result: await this.videos.mine(req.principal.sub, status, p.page, p.size),
    };
  }
  @Get('latest') async latest(
    @Query('page') page?: string,
    @Query('size') size?: string,
  ) {
    const p = pagination(page, size);
    return { code: 1000, result: await this.videos.latest(p.page, p.size) };
  }
  @Post(':id/view') @HttpCode(204) async view(@Param('id') id: string) {
    await this.videos.view(id);
  }
  @Get(':id/stream')
  @ApiOperation({ description: 'Streams an approved video and supports byte ranges.' })
  async stream(
    @Param('id') id: string,
    @Headers('range') range: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.videos.stream(id, range);
    response.status(result.status);
    response.setHeader('Accept-Ranges', 'bytes');
    response.setHeader('Cache-Control', 'no-store');
    if (result.contentRange)
      response.setHeader('Content-Range', result.contentRange);
    if (!result.stream) return;
    return new StreamableFile(result.stream, {
      type: result.type,
      length: result.length,
    });
  }
  @Get(':id/cover')
  @UseGuards(OptionalAccessGuard)
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async cover(@Param('id') id: string, @Req() req: Partial<AuthenticatedRequest>) {
    return this.videos.cover(id, req.principal);
  }
  @Get(':id/playback')
  @ApiOperation({
    description:
      'Public for approved videos. Send a Bearer access token for personal interaction status or owner access to unapproved videos.',
  })
  @UseGuards(OptionalAccessGuard)
  async playback(
    @Param('id') id: string,
    @Req() req: Partial<AuthenticatedRequest>,
  ) {
    return {
      code: 1000,
      result: await this.videos.playback(id, req.principal?.sub),
    };
  }
  @Get(':id')
  @ApiOperation({
    description:
      'Public for approved videos. Send a Bearer access token to access an unapproved video as its owner or a reviewer.',
  })
  @UseGuards(OptionalAccessGuard)
  async detail(
    @Param('id') id: string,
    @Req() req: Partial<AuthenticatedRequest>,
  ) {
    return {
      code: 1000,
      result: await this.videos.detail(
        id,
        req.principal?.sub,
        req.principal?.scope,
      ),
    };
  }
}
