import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class GoogleLoginDto {
  @ApiProperty({ description: 'Google Identity Services ID token (the `credential` field)' })
  @IsString()
  @MinLength(20)
  @MaxLength(4096)
  credential!: string;
}
