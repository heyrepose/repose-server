import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ListingCondition, ListingStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/** Fits Decimal(10,2); rules out "NaN", "Infinity", exponents and extra decimals. */
const PRICE = /^\d{1,7}(\.\d{1,2})?$/;
const PRICE_MESSAGE = 'priceAed must be an amount in AED with up to 2 decimals';

export class CreateListingDto {
  @ApiProperty()
  @IsUUID()
  categoryId!: string;
}

export class UpdateListingDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  title?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(80)
  brand?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  size?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({ enum: ListingCondition })
  @IsOptional()
  @IsEnum(ListingCondition)
  condition?: ListingCondition;

  @ApiPropertyOptional({ example: '149.50', description: 'Decimal string AED' })
  @IsOptional()
  @IsString()
  @Matches(PRICE, { message: PRICE_MESSAGE })
  priceAed?: string;
}

export class PublishListingDto {
  @ApiProperty({ enum: ListingCondition })
  @IsEnum(ListingCondition)
  condition!: ListingCondition;

  @ApiProperty({ example: '149.50', description: 'Decimal string AED' })
  @IsString()
  @Matches(PRICE, { message: PRICE_MESSAGE })
  priceAed!: string;
}

export class ConfirmImageDto {
  @ApiProperty()
  @IsUrl({ require_protocol: true })
  url!: string;

  @ApiProperty()
  @IsNumber()
  @Min(0)
  sortOrder!: number;
}

export class ConfirmPhotosDto {
  @ApiProperty({ type: [ConfirmImageDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => ConfirmImageDto)
  images!: ConfirmImageDto[];
}

export class ReportListingDto {
  @ApiProperty({ example: 'COUNTERFEIT_SUSPECTED' })
  @IsString()
  @MaxLength(500)
  reason!: string;
}

export class ListSellerListingsDto {
  @ApiPropertyOptional({ enum: ListingStatus })
  @IsOptional()
  @IsEnum(ListingStatus)
  status?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  limit?: number;
}

export class SitemapQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  cursor?: string;

  @ApiPropertyOptional({ default: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number;
}
