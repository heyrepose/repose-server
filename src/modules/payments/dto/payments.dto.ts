import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

export class CreateCheckoutDto {
  @ApiProperty({ format: 'uuid', description: 'A PENDING_PAYMENT order owned by the caller' })
  @IsUUID('4')
  orderId!: string;
}
