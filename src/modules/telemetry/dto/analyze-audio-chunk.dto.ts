import { ApiProperty } from '@nestjs/swagger';
import { IsArray, IsNumber, ArrayMinSize, Min, Max } from 'class-validator';

export class AnalyzeAudioChunkDto {
  @ApiProperty({
    description: 'Mono float32 PCM audio samples normalized in [-1.0, 1.0]',
    type: [Number],
  })
  @IsArray()
  @ArrayMinSize(1600)
  @IsNumber({}, { each: true })
  audioSamples!: number[];

  @ApiProperty({ example: 16000, description: 'Sampling rate in Hz (default 16000)' })
  @IsNumber()
  @Min(8000)
  @Max(96000)
  sampleRate!: number;
}
