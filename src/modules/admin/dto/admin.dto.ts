import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  DisputeResolution,
  ListingStatus,
  OrderStatus,
  UserStatus,
} from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/** Moderation targets: only statuses an admin may set. */
export enum AdminModerationStatus {
  REMOVED = 'REMOVED',
  ACTIVE = 'ACTIVE',
  FLAGGED = 'FLAGGED',
}

export class AdminReportsQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class AdminListQueryDto extends AdminReportsQueryDto {
  @ApiPropertyOptional({ description: 'Search text' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}

export enum CustomerKind {
  BUYERS = 'BUYERS',
  SELLERS = 'SELLERS',
}

export class AdminUsersQueryDto extends AdminListQueryDto {
  @ApiPropertyOptional({ enum: CustomerKind })
  @IsOptional()
  @IsEnum(CustomerKind)
  kind?: CustomerKind;

  @ApiPropertyOptional({ enum: UserStatus })
  @IsOptional()
  @IsEnum(UserStatus)
  status?: UserStatus;
}

export class AdminListingsQueryDto extends AdminListQueryDto {
  @ApiPropertyOptional({ enum: ListingStatus })
  @IsOptional()
  @IsEnum(ListingStatus)
  status?: ListingStatus;
}

export class ModerateListingDto {
  @ApiProperty({ enum: AdminModerationStatus })
  @IsEnum(AdminModerationStatus)
  status!: AdminModerationStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
}

export class UpdateCategoryAdminDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;
}

export class UpdateUserStatusDto {
  @ApiProperty({ enum: [UserStatus.ACTIVE, UserStatus.SUSPENDED, UserStatus.BANNED] })
  @IsEnum(UserStatus)
  status!: UserStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
}

export class AdminOrdersQueryDto extends AdminListQueryDto {
  @ApiPropertyOptional({ example: '2026-11-01' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be a date (YYYY-MM-DD)' })
  from?: string;

  @ApiPropertyOptional({ example: '2026-11-30' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be a date (YYYY-MM-DD)' })
  to?: string;

  @ApiPropertyOptional({ enum: OrderStatus })
  @IsOptional()
  @IsEnum(OrderStatus)
  status?: OrderStatus;
}

export class ResolveDisputeDto {
  @ApiProperty({ enum: DisputeResolution })
  @IsEnum(DisputeResolution)
  resolution!: DisputeResolution;

  @ApiProperty({ description: 'Why, for the record', minLength: 5 })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(5)
  @MaxLength(2000)
  note!: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class FinanceQueryDto {
  @ApiProperty({ example: '2026-11-01' })
  @Matches(DAY, { message: 'from must be a date (YYYY-MM-DD)' })
  from!: string;

  @ApiProperty({ example: '2026-11-30' })
  @Matches(DAY, { message: 'to must be a date (YYYY-MM-DD)' })
  to!: string;
}
