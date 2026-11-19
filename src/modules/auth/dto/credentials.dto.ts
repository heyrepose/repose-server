import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsOptional,
  IsPhoneNumber,
  IsString,
  Length,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { IsAcceptablePassword } from '../password.util';
import { toNormalizedEmail, toNormalizedPhone } from './signup.dto';

export class ForgotPasswordDto {
  @ApiProperty({ description: 'Email or phone of the account', example: '+971501234567' })
  @IsString()
  @MinLength(3)
  @MaxLength(254)
  identifier!: string;
}

/** Either (phone + code) from an SMS OTP, or (token) from an emailed link. */
export class ResetPasswordDto {
  @ApiPropertyOptional({ example: '+971501234567' })
  @ValidateIf((o: ResetPasswordDto) => !o.token)
  @Transform(toNormalizedPhone)
  @IsPhoneNumber()
  phone?: string;

  @ApiPropertyOptional({ example: '482913' })
  @ValidateIf((o: ResetPasswordDto) => !o.token)
  @IsString()
  @Length(6, 6)
  code?: string;

  @ApiPropertyOptional({ description: 'Token from the emailed reset link' })
  @ValidateIf((o: ResetPasswordDto) => !o.phone && !o.code)
  @IsString()
  @MaxLength(200)
  token?: string;

  @ApiProperty()
  @IsAcceptablePassword()
  newPassword!: string;
}

export class ChangePasswordDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  currentPassword!: string;

  @ApiProperty()
  @IsAcceptablePassword()
  newPassword!: string;
}

export class VerifyEmailDto {
  @ApiProperty()
  @IsString()
  @MinLength(10)
  @MaxLength(200)
  token!: string;
}

export class ChangeEmailDto {
  @ApiProperty({ example: 'new@repose.ae' })
  @Transform(toNormalizedEmail)
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @ApiPropertyOptional({ description: 'Required when the account has a password' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  currentPassword?: string;
}

export class RequestPhoneChangeDto {
  @ApiProperty({ example: '+971501234567' })
  @Transform(toNormalizedPhone)
  @IsPhoneNumber()
  phone!: string;
}

export class VerifyPhoneChangeDto {
  @ApiProperty({ example: '+971501234567' })
  @Transform(toNormalizedPhone)
  @IsPhoneNumber()
  phone!: string;

  @ApiProperty({ example: '482913' })
  @IsString()
  @Length(6, 6)
  code!: string;
}
