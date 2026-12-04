import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsOptional,
  IsNumber,
  Min,
  Max,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class NormalizedRoiDto {
  @ApiProperty({ example: 0.15 })
  @IsNumber()
  @Min(0)
  @Max(1)
  x!: number;

  @ApiProperty({ example: 0.15 })
  @IsNumber()
  @Min(0)
  @Max(1)
  y!: number;

  @ApiProperty({ example: 0.7 })
  @IsNumber()
  @Min(0.05)
  @Max(1)
  width!: number;

  @ApiProperty({ example: 0.7 })
  @IsNumber()
  @Min(0.05)
  @Max(1)
  height!: number;
}

export class ExtractIdCardDto {
  @ApiProperty({
    description: 'Base64 data URL of camera frame containing the candidate ID card',
    example: 'data:image/jpeg;base64,...',
  })
  @IsString()
  image!: string;

  @ApiPropertyOptional({ type: NormalizedRoiDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => NormalizedRoiDto)
  roi?: NormalizedRoiDto;
}
