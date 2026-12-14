import {
  Injectable,
  ForbiddenException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { LogBrowserEventDto } from './dto/log-browser-event.dto';
import { LogAiEventDto } from './dto/log-ai-event.dto';
import { AnalyzeAudioChunkDto } from './dto/analyze-audio-chunk.dto';
import { AttemptStatus, ProctoringEventSeverity } from '@prisma/client';
import { recalculateRiskScore } from '../../common/utils/risk-score.util';

@Injectable()
export class TelemetryService {
  private readonly logger = new Logger(TelemetryService.name);
  private readonly aiServiceUrl = (
    process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000'
  ).replace(/\/$/, '');
  private readonly recentAudioAlerts = new Map<string, number>();

  constructor(private readonly prisma: PrismaService) {}

  async logBrowserEvent(
    candidateId: string,
    attemptId: string,
    dto: LogBrowserEventDto,
  ) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: { assessment: true },
    });

    if (!attempt || attempt.candidateId !== candidateId) {
      throw new ForbiddenException('Attempt not found or access denied');
    }

    if (attempt.status !== AttemptStatus.IN_PROGRESS) {
      throw new BadRequestException(
        `Cannot log telemetry events. Attempt is currently ${attempt.status}`,
      );
    }

    let nextTabSwitchCount = attempt.tabSwitchCount;
    let effectiveSeverity = dto.severity;

    // Automatically increment tab switch count if the event is a TAB_SWITCH
    if (dto.eventType === 'TAB_SWITCH') {
      const updated = await this.prisma.examAttempt.update({
        where: { id: attemptId },
        data: {
          tabSwitchCount: {
            increment: 1,
          },
        },
      });
      nextTabSwitchCount = updated.tabSwitchCount;

      if (nextTabSwitchCount >= (attempt.assessment.maxTabSwitches || 5)) {
        effectiveSeverity = ProctoringEventSeverity.CRITICAL;
      }
    }

    // Insert the proctoring event
    const event = await this.prisma.proctoringEvent.create({
      data: {
        attemptId,
        source: 'Browser',
        eventType: dto.eventType,
        severity: effectiveSeverity,
        description: dto.description,
      },
    });

    const riskScore = await recalculateRiskScore(this.prisma, attemptId);

    return {
      success: true,
      eventId: event.id,
      tabSwitchCount: nextTabSwitchCount,
      riskLevel: riskScore.riskLevel,
    };
  }

  async logAiEvent(candidateId: string, attemptId: string, dto: LogAiEventDto) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
    });

    if (!attempt || attempt.candidateId !== candidateId) {
      throw new ForbiddenException('Attempt not found or access denied');
    }

    if (attempt.status !== AttemptStatus.IN_PROGRESS) {
      throw new BadRequestException(
        `Cannot log telemetry events. Attempt is currently ${attempt.status}`,
      );
    }

    // Insert the proctoring event
    const event = await this.prisma.proctoringEvent.create({
      data: {
        attemptId,
        source: 'AI',
        eventType: dto.eventType,
        severity: dto.severity,
        confidence: dto.confidence,
        durationSeconds: dto.durationSeconds,
        description: dto.description,
        evidenceType: dto.evidenceType,
        evidenceUrl: dto.evidenceUrl,
      },
    });

    const riskScore = await recalculateRiskScore(this.prisma, attemptId);

    return {
      success: true,
      eventId: event.id,
      riskLevel: riskScore.riskLevel,
    };
  }

  async analyzeAndLogAudio(
    candidateId: string,
    attemptId: string,
    dto: AnalyzeAudioChunkDto,
  ) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
    });

    if (!attempt || attempt.candidateId !== candidateId) {
      throw new ForbiddenException('Attempt not found or access denied');
    }

    if (attempt.status !== AttemptStatus.IN_PROGRESS) {
      return {
        status: 'SKIPPED',
        flagged: false,
        isSuspicious: false,
        detectedClass: null,
        confidence: 0,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);

    let aiResult: any;
    try {
      const response = await fetch(`${this.aiServiceUrl}/api/audio/analyze-chunk-raw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: attemptId,
          audio_samples: dto.audioSamples,
          sample_rate: dto.sampleRate,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        this.logger.warn(`YAMNet AI audio service returned ${response.status}: ${text}`);
        return {
          status: 'AI_UNAVAILABLE',
          flagged: false,
          isSuspicious: false,
          detectedClass: null,
          confidence: 0,
        };
      }

      aiResult = await response.json();
    } catch (err) {
      this.logger.warn(`YAMNet AI audio analysis failed: ${(err as Error).message}`);
      return {
        status: 'AI_UNAVAILABLE',
        flagged: false,
        isSuspicious: false,
        detectedClass: null,
        confidence: 0,
      };
    } finally {
      clearTimeout(timer);
    }

    const structured = aiResult?.event || aiResult?.classification?.structured_event || null;
    const isSuspicious = Boolean(aiResult?.is_suspicious ?? structured?.is_suspicious);
    const isFlagged = Boolean(aiResult?.is_flagged && isSuspicious);
    const detectedClass: string =
      structured?.detected_class ||
      aiResult?.classification?.top_prediction?.class_name ||
      'Silence';
    const rawConfidence: number = Number(
      structured?.confidence ?? aiResult?.classification?.top_prediction?.confidence ?? 0,
    );
    const confidence = Number(Math.min(1, Math.max(0, rawConfidence)).toFixed(3));
    const confidencePct = Math.round(confidence * 100);
    const durationSeconds = Number(
      structured?.duration ?? aiResult?.classification?.duration_seconds ?? 1.0,
    );
    const yamnetCategory: string = structured?.event_type || 'normal_sound';
    const topPredictions: Array<{ class_name: string; confidence: number }> =
      aiResult?.classification?.top_predictions || [];

    if (!isFlagged) {
      return {
        status: 'OK',
        flagged: false,
        isSuspicious,
        detectedClass,
        confidence,
        confidencePct,
        category: yamnetCategory,
        topPredictions: topPredictions.slice(0, 3),
      };
    }

    // Map YAMNet audio category to ProctoringEvent type, severity & display label
    let eventType = 'SUSPICIOUS_AUDIO_DETECTED';
    let severity: ProctoringEventSeverity = ProctoringEventSeverity.MEDIUM;
    let categoryLabel = 'Suspicious Audio';

    if (yamnetCategory === 'mobile_ringtone') {
      eventType = 'MOBILE_RINGTONE_DETECTED';
      severity = ProctoringEventSeverity.CRITICAL;
      categoryLabel = 'Mobile Ringtone / Phone Alert';
    } else if (yamnetCategory === 'door_event') {
      eventType = 'DOOR_SOUND_DETECTED';
      severity = ProctoringEventSeverity.HIGH;
      categoryLabel = 'Door Sound';
    } else if (yamnetCategory === 'human_voice') {
      eventType = detectedClass.toLowerCase().includes('whisper')
        ? 'WHISPERING_DETECTED'
        : 'VOICE_DETECTED';
      severity =
        confidence >= 0.8
          ? ProctoringEventSeverity.CRITICAL
          : ProctoringEventSeverity.HIGH;
      categoryLabel = 'Human Voice / Speech';
    } else if (yamnetCategory === 'media_playback') {
      eventType = 'MEDIA_AUDIO_DETECTED';
      severity = ProctoringEventSeverity.HIGH;
      categoryLabel = 'Media / Song / Music';
    }

    // Prevent rapid duplicate logs within 4 seconds for the same attempt + eventType
    const dedupKey = `${attemptId}:${eventType}`;
    const lastLoggedAt = this.recentAudioAlerts.get(dedupKey) || 0;
    const now = Date.now();
    if (now - lastLoggedAt < 4000) {
      return {
        status: 'DEDUPLICATED',
        flagged: true,
        isSuspicious: true,
        eventType,
        severity,
        detectedClass,
        confidence,
        confidencePct,
        category: categoryLabel,
      };
    }
    this.recentAudioAlerts.set(dedupKey, now);

    const topSummary = topPredictions
      .slice(0, 3)
      .map((p) => `${p.class_name} (${Math.round(Number(p.confidence) * 100)}%)`)
      .join(', ');

    const description =
      `YAMNet Audio [${categoryLabel}]: Detected "${detectedClass}" with ${confidencePct}% confidence` +
      ` (duration: ${durationSeconds.toFixed(1)}s)` +
      (topSummary ? ` — Top classes: ${topSummary}` : '');

    const savedEvent = await this.prisma.proctoringEvent.create({
      data: {
        attemptId,
        source: 'AI',
        eventType,
        severity,
        confidence,
        durationSeconds,
        description,
      },
    });

    const riskScore = await recalculateRiskScore(this.prisma, attemptId);

    return {
      status: 'VIOLATION',
      flagged: true,
      isSuspicious: true,
      eventId: savedEvent.id,
      eventType,
      severity,
      detectedClass,
      confidence,
      confidencePct,
      category: categoryLabel,
      description,
      riskLevel: riskScore.riskLevel,
      topPredictions: topPredictions.slice(0, 3),
    };
  }
}
