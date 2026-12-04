import { Controller, Get, Post, Body, Param, UseGuards } from '@nestjs/common';
import { VerificationService } from './verification.service';
import { SubmitRoomVerificationDto } from './dto/submit-room-verification.dto';
import { SubmitIdentityVerificationDto } from './dto/submit-identity-verification.dto';
import { ExtractIdCardDto } from './dto/extract-id-card.dto';
import { VerifyLiveIdentityDto } from './dto/verify-live-identity.dto';
import { MonitorFrameDto } from './dto/monitor-frame.dto';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UserRole } from '@prisma/client';

@ApiTags('Verification (Candidate Portal)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.CANDIDATE)
@Controller('verification')
export class VerificationController {
  constructor(private readonly verificationService: VerificationService) {}

  @Get(':attemptId/status')
  @ApiOperation({ summary: 'Poll the identity verification status before exam start' })
  getStatus(
    @CurrentUser() user: any,
    @Param('attemptId') attemptId: string,
  ) {
    return this.verificationService.getVerificationStatus(user.candidateId, attemptId);
  }

  @Get(':attemptId/room/status')
  @ApiOperation({ summary: 'Poll the room environment verification status' })
  getRoomStatus(
    @CurrentUser() user: any,
    @Param('attemptId') attemptId: string,
  ) {
    return this.verificationService.getRoomVerificationStatus(user.candidateId, attemptId);
  }

  @Post(':attemptId/id-card/extract')
  @ApiOperation({ summary: 'Extract candidate portrait photo and embeddings from ID card shown to camera' })
  extractIdCard(
    @CurrentUser() user: any,
    @Param('attemptId') attemptId: string,
    @Body() dto: ExtractIdCardDto,
  ) {
    return this.verificationService.extractIdCard(user.candidateId, attemptId, dto);
  }

  @Post(':attemptId/identity/verify')
  @ApiOperation({ summary: 'Match live camera face against extracted ID card photo using pretrained ArcFace + FaceNet512 ensemble & anti-spoofing' })
  verifyLiveIdentity(
    @CurrentUser() user: any,
    @Param('attemptId') attemptId: string,
    @Body() dto: VerifyLiveIdentityDto,
  ) {
    return this.verificationService.verifyLiveIdentity(user.candidateId, attemptId, dto);
  }

  @Post(':attemptId/monitor')
  @ApiOperation({ summary: 'Run continuous live-exam AI face presence, multi-person, identity match, and head-pose check' })
  monitorLiveFrame(
    @CurrentUser() user: any,
    @Param('attemptId') attemptId: string,
    @Body() dto: MonitorFrameDto,
  ) {
    return this.verificationService.monitorLiveFrame(user.candidateId, attemptId, dto);
  }

  @Post(':attemptId/room')
  @ApiOperation({ summary: 'Submit or update room verification checklist status' })
  submitRoomVerification(
    @CurrentUser() user: any,
    @Param('attemptId') attemptId: string,
    @Body() dto: SubmitRoomVerificationDto,
  ) {
    return this.verificationService.submitRoomVerification(user.candidateId, attemptId, dto);
  }

  @Post(':attemptId/identity')
  @ApiOperation({ summary: 'Submit identity verification results (Face Match & Liveness)' })
  submitIdentityVerification(
    @CurrentUser() user: any,
    @Param('attemptId') attemptId: string,
    @Body() dto: SubmitIdentityVerificationDto,
  ) {
    return this.verificationService.submitIdentityVerification(user.candidateId, attemptId, dto);
  }
}
