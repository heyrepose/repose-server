import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class LoginDto {
  @ApiProperty({ description: 'Email or phone', example: '+971501234567' })
  @IsString()
  @MinLength(3)
  @MaxLength(254)
  identifier!: string;

  // No complexity rules here: login must accept whatever the account already has
  // and must not reveal the password policy to someone guessing.
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  password!: string;
}

export class RefreshDto {
  @ApiPropertyOptional({
    description: 'Refresh token — provided in body by mobile; web uses the httpOnly cookie',
  })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  refreshToken?: string;
}
