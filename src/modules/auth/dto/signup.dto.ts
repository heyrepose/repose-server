import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsOptional,
  IsPhoneNumber,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { normalizeEmail, normalizePhone } from '../identity.util';
import { IsAcceptablePassword } from '../password.util';

export const toNormalizedEmail = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? normalizeEmail(value) : value;
export const toNormalizedPhone = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? normalizePhone(value) : value;

export class SignupDto {
  @ApiPropertyOptional({ example: '+971501234567' })
  @IsOptional()
  @Transform(toNormalizedPhone)
  @IsPhoneNumber(undefined, { message: 'phone must be a valid phone number' })
  phone?: string;

  @ApiPropertyOptional({ example: 'amara@repose.ae' })
  @IsOptional()
  @Transform(toNormalizedEmail)
  @IsEmail()
  @MaxLength(254)
  email?: string;

  @ApiProperty({ example: 'Amara Studio' })
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  fullName!: string;

  @ApiPropertyOptional({
    description:
      'Optional for phone-only OTP accounts. 8–72 chars with at least one letter and one number.',
  })
  @IsOptional()
  @IsAcceptablePassword()
  password?: string;
}
