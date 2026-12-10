import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
export class CommentDto {
  @ApiProperty({ example: 'Great video!', maxLength: 500 })
  @IsString()
  @Matches(/\S/)
  @MaxLength(500)
  content!: string;

  @IsOptional() @IsUUID() parentCommentId?: string;
  @IsOptional() @IsUUID() replyToCommentId?: string;
  @IsOptional() @IsUUID('4') clientMutationId?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ArrayUnique()
  @IsString({ each: true })
  @MaxLength(36, { each: true })
  mentionedUserIds?: string[];
}
