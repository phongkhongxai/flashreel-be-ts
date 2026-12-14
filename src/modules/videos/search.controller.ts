import {
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/access.guard.js';
import { OptionalAccessGuard } from '../auth/optional-access.guard.js';
import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { searchTypes, SearchService } from './search.service.js';
import type { SearchType } from './search.service.js';

class SearchQuery {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @IsIn(['all', ...searchTypes])
  type?: SearchType | 'all';

  @IsOptional()
  @IsString()
  @MaxLength(60)
  @Matches(/^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_]*$/u)
  hashtag?: string;

  @IsOptional()
  @IsUUID()
  soundId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  @Matches(/^[A-Za-z0-9_-]+$/)
  cursor?: string;

  @IsOptional()
  @Matches(/^(?:[1-9]|[12]\d|30)$/)
  size?: string;
}

@Controller('search')
export class SearchController {
  constructor(private readonly search: SearchService) {}

  @Get('avatars/:id')
  @Header('Cache-Control', 'private, max-age=60')
  @Header('X-Content-Type-Options', 'nosniff')
  avatar(@Param('id', ParseUUIDPipe) id: string) {
    return this.search.avatar(id);
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(OptionalAccessGuard)
  async list(
    @Query() query: SearchQuery,
    @Req() req: Partial<AuthenticatedRequest>,
  ) {
    const result = await this.search.find({
      query: query.q ?? '',
      viewerId: req.principal?.userId,
      type: query.type ?? 'all',
      hashtag: query.hashtag,
      soundId: query.soundId,
      cursor: query.cursor,
      size: query.size ? Number(query.size) : 20,
    });
    return { code: 1000, result };
  }
}
