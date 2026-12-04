import { ApiProperty } from '@nestjs/swagger';
import { IsString } from 'class-validator';

export class MonitorFrameDto {
  @ApiProperty({
    description: 'Base64 data URL of current live exam webcam frame',
    example: 'data:image/jpeg;base64,...',
  })
  @IsString()
  liveImage!: string;
}
