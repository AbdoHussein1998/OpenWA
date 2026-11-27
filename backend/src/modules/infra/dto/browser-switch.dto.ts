import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class BrowserRollbackDto {
  @ApiProperty({ description: 'Explicit single-node maintenance confirmation' })
  @IsBoolean()
  singleNodeConfirmed!: boolean;
}
