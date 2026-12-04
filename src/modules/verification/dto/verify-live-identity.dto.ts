import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsOptional, IsArray, IsBoolean } from 'class-validator';

export class VerifyLiveIdentityDto {
  @ApiProperty({
    description: 'Base64 data URL of primary live webcam frame',
    example: 'data:image/jpeg;base64,...',
  })
  @IsString()
  liveImage!: string;

  @ApiPropertyOptional({
    description: 'Additional sequential live webcam frames for micro-motion liveness verification',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  liveFrames?: string[];

  @ApiPropertyOptional({
    description: 'Whether to enforce anti-spoofing liveness check (default true)',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  enforceLiveness?: boolean;
}
