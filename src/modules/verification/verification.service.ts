import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ServiceUnavailableException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SubmitRoomVerificationDto } from './dto/submit-room-verification.dto';
import { SubmitIdentityVerificationDto } from './dto/submit-identity-verification.dto';
import { ExtractIdCardDto } from './dto/extract-id-card.dto';
import { VerifyLiveIdentityDto } from './dto/verify-live-identity.dto';
import { MonitorFrameDto } from './dto/monitor-frame.dto';
import {
  AttemptStatus,
  EvidenceType,
  ProctoringEventSeverity,
  VerificationStatus,
} from '@prisma/client';
import { recalculateRiskScore } from '../../common/utils/risk-score.util';

@Injectable()
export class VerificationService {
  private readonly logger = new Logger(VerificationService.name);
  private readonly aiServiceUrl = (
    process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000'
  ).replace(/\/$/, '');

  constructor(private readonly prisma: PrismaService) {}

  private async callAiService<T = any>(
    path: string,
    body: Record<string, any>,
    timeoutMs = 60000,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(`${this.aiServiceUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const msg =
          data?.detail || data?.message || `AI service error (${res.status})`;
        throw new BadRequestException(msg);
      }
      return data as T;
    } catch (err: any) {
      if (err instanceof BadRequestException) {
        throw err;
      }
      if (err?.name === 'AbortError') {
        throw new ServiceUnavailableException(
          'AI facial verification timed out. Please try again.',
        );
      }
      this.logger.error(
        `Failed to communicate with AI service at ${this.aiServiceUrl}${path}: ${err?.message || err}`,
      );
      throw new ServiceUnavailableException(
        'AI facial verification service is currently unavailable. Please ensure the AI service is running on port 8000.',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async callAiVisionService(
    liveImageBase64: string,
    attemptId: string,
    timeoutMs = 30000,
  ): Promise<{
    status?: string;
    person_count?: number;
    detected_objects?: Array<{ label: string; confidence: number; box: number[]; source: string }>;
    violations?: Array<{
      eventType: string;
      severity: string;
      confidence?: number;
      description?: string;
    }>;
  } | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const base64Payload = liveImageBase64.includes(',')
        ? liveImageBase64.split(',', 2)[1]
        : liveImageBase64;
      const imgBuffer = Buffer.from(base64Payload, 'base64');

      const formData = new FormData();
      formData.append(
        'file',
        new Blob([imgBuffer], { type: 'image/jpeg' }),
        'frame.jpg',
      );
      formData.append('attempt_id', attemptId);

      const res = await fetch(`${this.aiServiceUrl}/api/vision/analyze`, {
        method: 'POST',
        body: formData,
        signal: controller.signal,
      });

      if (!res.ok) {
        this.logger.warn(
          `AI vision analyze returned ${res.status} for attempt ${attemptId}`,
        );
        return null;
      }
      return (await res.json()) as any;
    } catch (err: any) {
      this.logger.warn(
        `AI vision analyze skipped for attempt ${attemptId}: ${err?.message || err}`,
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async getVerificationStatus(candidateId: string, attemptId: string) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
    });

    if (!attempt || attempt.candidateId !== candidateId) {
      throw new ForbiddenException('Attempt not found or access denied');
    }

    const verification = await this.prisma.identityVerification.findUnique({
      where: { attemptId },
      select: {
        id: true,
        candidateId: true,
        attemptId: true,
        status: true,
        similarityScore: true,
        faceMatchConfidence: true,
        livenessPassed: true,
        verificationAttempts: true,
        verifiedAt: true,
        idCardImageUrl: true,
        extractedIdFaceUrl: true,
        liveFaceImageUrl: true,
        verificationDetails: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!verification) {
      throw new NotFoundException(
        'Verification record not found for this attempt',
      );
    }

    return verification;
  }

  async getRoomVerificationStatus(candidateId: string, attemptId: string) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
    });

    if (!attempt || attempt.candidateId !== candidateId) {
      throw new ForbiddenException('Attempt not found or access denied');
    }

    const verification = await this.prisma.roomVerification.findUnique({
      where: { attemptId },
    });

    if (!verification) {
      throw new NotFoundException(
        'Room verification record not found for this attempt',
      );
    }

    return verification;
  }

  async extractIdCard(
    candidateId: string,
    attemptId: string,
    dto: ExtractIdCardDto,
  ) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
    });

    if (!attempt || attempt.candidateId !== candidateId) {
      throw new ForbiddenException('Attempt not found or access denied');
    }

    const aiResult = await this.callAiService<any>('/api/v1/face/extract-id', {
      image: dto.image,
      roi: dto.roi ?? null,
    });

    if (!aiResult?.success) {
      return {
        success: false,
        code: aiResult?.code || 'ID_FACE_NOT_FOUND',
        message:
          aiResult?.message ||
          'Could not extract a clear portrait face from the ID card.',
      };
    }

    const existing = await this.prisma.identityVerification.findUnique({
      where: { attemptId },
    });

    const existingEmb = (existing?.referenceEmbeddings as Record<string, any>) || {};
    const mergedEmbeddings = {
      ...existingEmb,
      id_arcface: aiResult.embeddings?.arcface,
      id_facenet512: aiResult.embeddings?.facenet512,
    };

    const existingDetails =
      (existing?.verificationDetails as Record<string, any>) || {};
    const mergedDetails = {
      ...existingDetails,
      idExtraction: {
        detectorUsed: aiResult.detector_used,
        faceConfidence: aiResult.face_confidence,
        rotationApplied: aiResult.rotation_applied,
        quality: aiResult.quality,
        extractedAt: new Date().toISOString(),
      },
    };

    await this.prisma.identityVerification.upsert({
      where: { attemptId },
      update: {
        status: VerificationStatus.PENDING,
        idCardImageUrl: aiResult.id_card_preview_image,
        extractedIdFaceUrl: aiResult.extracted_face_image,
        referenceEmbeddings: mergedEmbeddings,
        verificationDetails: mergedDetails,
      },
      create: {
        candidateId,
        attemptId,
        status: VerificationStatus.PENDING,
        idCardImageUrl: aiResult.id_card_preview_image,
        extractedIdFaceUrl: aiResult.extracted_face_image,
        referenceEmbeddings: mergedEmbeddings,
        verificationDetails: mergedDetails,
      },
    });

    return {
      success: true,
      code: aiResult.code,
      message: aiResult.message,
      extractedFaceImage: aiResult.extracted_face_image,
      idCardPreviewImage: aiResult.id_card_preview_image,
      faceConfidence: aiResult.face_confidence,
      detectorUsed: aiResult.detector_used,
      rotationApplied: aiResult.rotation_applied,
      quality: aiResult.quality,
    };
  }

  async verifyLiveIdentity(
    candidateId: string,
    attemptId: string,
    dto: VerifyLiveIdentityDto,
  ) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
    });

    if (!attempt || attempt.candidateId !== candidateId) {
      throw new ForbiddenException('Attempt not found or access denied');
    }

    const existing = await this.prisma.identityVerification.findUnique({
      where: { attemptId },
    });

    const storedEmb =
      (existing?.referenceEmbeddings as Record<string, any>) || null;
    const hasIdEmbeddings = Boolean(
      storedEmb?.id_arcface && storedEmb?.id_facenet512,
    );

    if (!hasIdEmbeddings && !existing?.extractedIdFaceUrl) {
      throw new BadRequestException(
        'Please scan and extract your ID card photo before live face verification.',
      );
    }

    const aiResult = await this.callAiService<any>('/api/v1/face/verify', {
      live_image: dto.liveImage,
      live_frames: dto.liveFrames ?? null,
      id_embeddings: hasIdEmbeddings
        ? {
            arcface: storedEmb!.id_arcface,
            facenet512: storedEmb!.id_facenet512,
          }
        : null,
      id_face_image: !hasIdEmbeddings ? existing?.extractedIdFaceUrl : null,
      enforce_liveness: dto.enforceLiveness ?? true,
    });

    const verified = Boolean(aiResult?.verified);
    const status = verified
      ? VerificationStatus.VERIFIED
      : VerificationStatus.FAILED;

    const mergedEmbeddings: Record<string, any> = {
      ...(storedEmb || {}),
    };
    if (verified && aiResult?.live_embeddings) {
      mergedEmbeddings.live_arcface = aiResult.live_embeddings.arcface;
      mergedEmbeddings.live_facenet512 = aiResult.live_embeddings.facenet512;
    }

    const existingDetails =
      (existing?.verificationDetails as Record<string, any>) || {};
    const mergedDetails = {
      ...existingDetails,
      lastVerification: {
        verified,
        matchPassed: Boolean(aiResult?.match_passed),
        livenessPassed: Boolean(aiResult?.liveness_passed),
        antispoofScore: aiResult?.antispoof_score ?? null,
        motionScore: aiResult?.motion_score ?? null,
        code: aiResult?.code,
        reason: aiResult?.reason,
        models: aiResult?.models ?? null,
        headPose: aiResult?.head_pose ?? null,
        checkedAt: new Date().toISOString(),
      },
    };

    const record = await this.prisma.identityVerification.upsert({
      where: { attemptId },
      update: {
        status,
        similarityScore: aiResult?.similarity_score ?? 0,
        faceMatchConfidence: aiResult?.face_match_confidence ?? 0,
        livenessPassed: Boolean(aiResult?.liveness_passed),
        verificationAttempts: { increment: 1 },
        verifiedAt: verified ? new Date() : null,
        liveFaceImageUrl: aiResult?.live_face_image || existing?.liveFaceImageUrl,
        referenceEmbeddings: mergedEmbeddings,
        verificationDetails: mergedDetails,
      },
      create: {
        candidateId,
        attemptId,
        status,
        similarityScore: aiResult?.similarity_score ?? 0,
        faceMatchConfidence: aiResult?.face_match_confidence ?? 0,
        livenessPassed: Boolean(aiResult?.liveness_passed),
        verificationAttempts: 1,
        verifiedAt: verified ? new Date() : null,
        liveFaceImageUrl: aiResult?.live_face_image || null,
        referenceEmbeddings: mergedEmbeddings,
        verificationDetails: mergedDetails,
      },
    });

    // Log audit/violation ProctoringEvent so Recruiter sees complete verification timeline
    if (verified) {
      await this.prisma.proctoringEvent.create({
        data: {
          attemptId,
          source: 'AI',
          eventType: 'IDENTITY_VERIFIED',
          severity: ProctoringEventSeverity.LOW,
          confidence: Number(
            Math.min(1, Math.max(0, (aiResult?.face_match_confidence ?? 90) / 100)).toFixed(2),
          ),
          description:
            aiResult?.reason ||
            `ID card photo matched live candidate face (${aiResult?.similarity_score ?? 0}%).`,
          evidenceType: EvidenceType.SCREENSHOT,
          evidenceUrl: aiResult?.live_face_image || null,
        },
      });
    } else {
      const severity =
        aiResult?.code === 'MULTIPLE_FACES_DETECTED' ||
        aiResult?.code === 'LIVENESS_FAILED_SPOOF' ||
        aiResult?.code === 'LIVENESS_FAILED_STATIC'
          ? ProctoringEventSeverity.CRITICAL
          : ProctoringEventSeverity.HIGH;

      await this.prisma.proctoringEvent.create({
        data: {
          attemptId,
          source: 'AI',
          eventType: aiResult?.code || 'IDENTITY_VERIFICATION_FAILED',
          severity,
          confidence: Number(
            Math.min(1, Math.max(0, 1 - (aiResult?.similarity_score ?? 0) / 100)).toFixed(2),
          ),
          description:
            aiResult?.reason ||
            'Candidate live face failed to match ID card photo.',
          evidenceType: EvidenceType.SCREENSHOT,
          evidenceUrl: aiResult?.live_face_image || dto.liveImage,
        },
      });
    }

    await recalculateRiskScore(this.prisma, attemptId);

    return {
      verified,
      status: record.status,
      matchPassed: Boolean(aiResult?.match_passed),
      livenessPassed: Boolean(aiResult?.liveness_passed),
      antispoofScore: aiResult?.antispoof_score ?? null,
      similarityScore: record.similarityScore,
      faceMatchConfidence: record.faceMatchConfidence,
      faceCount: aiResult?.face_count ?? 0,
      code: aiResult?.code,
      reason: aiResult?.reason,
      models: aiResult?.models ?? null,
      headPose: aiResult?.head_pose ?? null,
      extractedIdFaceUrl: record.extractedIdFaceUrl,
      liveFaceImageUrl: record.liveFaceImageUrl,
      verificationAttempts: record.verificationAttempts,
      verifiedAt: record.verifiedAt,
    };
  }

  async monitorLiveFrame(
    candidateId: string,
    attemptId: string,
    dto: MonitorFrameDto,
  ) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: {
        assessment: true,
        identityVerification: true,
      },
    });

    if (!attempt || attempt.candidateId !== candidateId) {
      throw new ForbiddenException('Attempt not found or access denied');
    }

    if (attempt.status !== AttemptStatus.IN_PROGRESS) {
      return {
        status: 'SKIPPED',
        faceCount: 0,
        identityVerified: true,
        similarityScore: null,
        violations: [],
      };
    }

    const refEmb =
      (attempt.identityVerification?.referenceEmbeddings as Record<string, any>) ||
      null;

    const assessment = attempt.assessment;
    const shouldRunVision = Boolean(
      assessment.objectDetectionEnabled || assessment.personDetectionEnabled,
    );
    const shouldRunGaze = assessment.headGazeMonitoringEnabled !== false;

    const [aiResult, visionResult, gazeResult] = await Promise.all([
      this.callAiService<any>(
        '/api/v1/face/monitor',
        {
          live_image: dto.liveImage,
          reference_embeddings: refEmb
            ? {
                id_arcface: refEmb.id_arcface ?? null,
                id_facenet512: refEmb.id_facenet512 ?? null,
                live_arcface: refEmb.live_arcface ?? null,
                live_facenet512: refEmb.live_facenet512 ?? null,
              }
            : null,
        },
        30000,
      ),
      shouldRunVision
        ? this.callAiVisionService(dto.liveImage, attemptId, 30000)
        : Promise.resolve(null),
      shouldRunGaze
        ? this.callAiService<any>(
            '/api/gaze/analyze',
            {
              live_image: dto.liveImage,
              session_id: attemptId,
            },
            15000,
          ).catch((err) => {
            this.logger.warn(`MediaPipe gaze analysis skipped: ${(err as Error).message}`);
            return null;
          })
        : Promise.resolve(null),
    ]);

    const faceViolations: Array<{
      eventType: string;
      severity: string;
      confidence?: number;
      description?: string;
    }> = aiResult?.violations || [];

    const visionViolations: Array<{
      eventType: string;
      severity: string;
      confidence?: number;
      description?: string;
    }> = visionResult?.violations || [];

    const gazeViolations: Array<{
      eventType: string;
      severity: string;
      confidence?: number;
      description?: string;
    }> = gazeResult?.violations || [];

    // Merge face + YOLO vision + MediaPipe gaze/neck violations, avoiding duplicates on the same frame
    const hasNoFace = faceViolations.some((v) => v.eventType === 'NO_FACE_DETECTED');
    const hasMultiFace = faceViolations.some(
      (v) => v.eventType === 'MULTIPLE_FACES_DETECTED',
    );
    const hasMediaPipeHead = gazeViolations.some(
      (v) => v.eventType === 'HEAD_NECK_MOVEMENT',
    );

    const filteredFaceViolations = faceViolations.filter((v) => {
      if (v.eventType === 'HEAD_POSE_DEVIATION' && hasMediaPipeHead) return false;
      return true;
    });

    const mergedVisionViolations = visionViolations.filter((v) => {
      if (v.eventType === 'NO_PERSON' && hasNoFace) return false;
      if (v.eventType === 'MULTIPLE_PERSONS' && hasMultiFace) return false;
      return true;
    });

    const rawViolations = [
      ...filteredFaceViolations,
      ...mergedVisionViolations,
      ...gazeViolations,
    ];
    const loggedViolations: Array<any> = [];

    for (const v of rawViolations) {
      if (
        v.eventType === 'IDENTITY_MISMATCH' &&
        !assessment.identityVerificationEnabled
      ) {
        continue;
      }
      if (
        v.eventType === 'UNAUTHORIZED_OBJECT' &&
        !assessment.objectDetectionEnabled
      ) {
        continue;
      }
      if (
        (v.eventType === 'NO_FACE_DETECTED' ||
          v.eventType === 'MULTIPLE_FACES_DETECTED' ||
          v.eventType === 'NO_PERSON' ||
          v.eventType === 'MULTIPLE_PERSONS') &&
        !assessment.personDetectionEnabled
      ) {
        continue;
      }
      if (
        (v.eventType === 'HEAD_POSE_DEVIATION' ||
          v.eventType === 'EYE_GAZE_DEVIATION' ||
          v.eventType === 'HEAD_NECK_MOVEMENT') &&
        !assessment.headGazeMonitoringEnabled
      ) {
        continue;
      }

      const sevEnum =
        v.severity === 'CRITICAL'
          ? ProctoringEventSeverity.CRITICAL
          : v.severity === 'HIGH'
            ? ProctoringEventSeverity.HIGH
            : v.severity === 'MEDIUM'
              ? ProctoringEventSeverity.MEDIUM
              : ProctoringEventSeverity.LOW;

      const created = await this.prisma.proctoringEvent.create({
        data: {
          attemptId,
          source: 'AI',
          eventType: v.eventType,
          severity: sevEnum,
          confidence: v.confidence ?? 0.9,
          description: v.description || v.eventType,
          evidenceType: EvidenceType.SCREENSHOT,
          evidenceUrl: dto.liveImage,
        },
      });
      loggedViolations.push({
        id: created.id,
        eventType: created.eventType,
        severity: created.severity,
        description: created.description,
      });
    }

    if (loggedViolations.length > 0) {
      await recalculateRiskScore(this.prisma, attemptId);
    }

    return {
      status: loggedViolations.length > 0 ? 'VIOLATION' : 'OK',
      faceCount: aiResult?.face_count ?? 0,
      personCount: visionResult?.person_count ?? aiResult?.face_count ?? 0,
      detectedObjects: visionResult?.detected_objects ?? [],
      identityVerified: Boolean(aiResult?.identity_verified),
      similarityScore: aiResult?.similarity_score ?? null,
      headPose: gazeResult?.head_pose ?? aiResult?.head_pose ?? null,
      gaze: gazeResult
        ? {
            faceDetected: Boolean(gazeResult.face_detected),
            gazeDirection: gazeResult.gaze_direction ?? 'Center',
            stableGaze: gazeResult.stable_gaze ?? 'Center',
            hPos: gazeResult.h_pos ?? 0.5,
            vPos: gazeResult.v_pos ?? 0.5,
            gazeConfidence: gazeResult.gaze_confidence ?? null,
            gazeCounts: gazeResult.gaze_counts ?? null,
            headDirection: gazeResult.head_direction ?? 'Center',
            headPose: gazeResult.head_pose ?? null,
            warningMessage: gazeResult.warning_message ?? null,
          }
        : null,
      violations: loggedViolations,
    };
  }

  async submitRoomVerification(
    candidateId: string,
    attemptId: string,
    dto: SubmitRoomVerificationDto,
  ) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
    });

    if (!attempt || attempt.candidateId !== candidateId) {
      throw new ForbiddenException('Attempt not found or access denied');
    }

    const result = await this.prisma.roomVerification.upsert({
      where: { attemptId },
      update: {
        status: dto.status,
        fullRoomScanPassed: dto.fullRoomScanPassed,
        deskScanPassed: dto.deskScanPassed,
        prohibitedItemsDetected: dto.prohibitedItemsDetected,
        verifiedAt: dto.status === 'VERIFIED' ? new Date() : null,
      },
      create: {
        attemptId,
        status: dto.status,
        fullRoomScanPassed: dto.fullRoomScanPassed,
        deskScanPassed: dto.deskScanPassed,
        prohibitedItemsDetected: dto.prohibitedItemsDetected,
        verifiedAt: dto.status === 'VERIFIED' ? new Date() : null,
      },
    });

    await this.prisma.proctoringEvent.create({
      data: {
        attemptId,
        source: 'AI',
        eventType:
          dto.status === 'VERIFIED' ? 'ROOM_VERIFIED' : 'ROOM_SCAN_WARNING',
        severity:
          dto.status === 'VERIFIED'
            ? ProctoringEventSeverity.LOW
            : ProctoringEventSeverity.HIGH,
        description:
          dto.status === 'VERIFIED'
            ? '360-degree room and desk environment sweep completed cleanly.'
            : 'Room scan flagged potential workspace issues.',
      },
    });

    await recalculateRiskScore(this.prisma, attemptId);

    return result;
  }

  async submitIdentityVerification(
    candidateId: string,
    attemptId: string,
    dto: SubmitIdentityVerificationDto,
  ) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
    });

    if (!attempt || attempt.candidateId !== candidateId) {
      throw new ForbiddenException('Attempt not found or access denied');
    }

    return this.prisma.identityVerification.upsert({
      where: { attemptId },
      update: {
        status: dto.status,
        similarityScore: dto.similarityScore,
        faceMatchConfidence: dto.faceMatchConfidence,
        livenessPassed: dto.livenessPassed,
        verificationAttempts: { increment: 1 },
        verifiedAt: dto.status === 'VERIFIED' ? new Date() : null,
      },
      create: {
        candidateId,
        attemptId,
        status: dto.status,
        similarityScore: dto.similarityScore,
        faceMatchConfidence: dto.faceMatchConfidence,
        livenessPassed: dto.livenessPassed,
        verificationAttempts: 1,
        verifiedAt: dto.status === 'VERIFIED' ? new Date() : null,
      },
    });
  }
}
