import { ApiProperty } from '@nestjs/swagger';
import { OtpPurpose } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsIn, IsPhoneNumber, IsString, Length } from 'class-validator';
import { toNormalizedPhone } from './signup.dto';

/**
 * Purposes usable on the public OTP endpoints. RESET_PASSWORD and CHANGE_PHONE have
 * dedicated endpoints; accepting them here would let their codes mint login sessions.
 */
export const PUBLIC_OTP_PURPOSES = [OtpPurpose.SIGNUP, OtpPurpose.LOGIN] as const;

export class OtpRequestDto {
  @ApiProperty({ example: '+971501234567' })
  @Transform(toNormalizedPhone)
  @IsPhoneNumber()
  phone!: string;

  @ApiProperty({ enum: PUBLIC_OTP_PURPOSES, example: OtpPurpose.SIGNUP })
  @IsIn(PUBLIC_OTP_PURPOSES)
  purpose!: OtpPurpose;
}

export class OtpVerifyDto {
  @ApiProperty({ example: '+971501234567' })
  @Transform(toNormalizedPhone)
  @IsPhoneNumber()
  phone!: string;

  @ApiProperty({ example: '482913' })
  @IsString()
  @Length(6, 6)
  code!: string;

  @ApiProperty({ enum: PUBLIC_OTP_PURPOSES, example: OtpPurpose.SIGNUP })
  @IsIn(PUBLIC_OTP_PURPOSES)
  purpose!: OtpPurpose;
}
