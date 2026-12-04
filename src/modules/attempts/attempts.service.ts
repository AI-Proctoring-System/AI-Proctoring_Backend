import {
  Injectable,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SaveAnswersDto } from './dto/save-answers.dto';
import {
  AttemptStatus,
  AnswerStatus,
  NotificationType,
  VerificationStatus,
} from '@prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { recalculateRiskScore } from '../../common/utils/risk-score.util';

@Injectable()
export class AttemptsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
  ) {}

  async getScheduledAttempts(candidateId: string) {
    const invitations = await this.prisma.assessmentInvitation.findMany({
      where: { candidateId },
      include: {
        assessment: {
          select: {
            id: true,
            title: true,
            assessmentType: true,
            instructions: true,
            examDate: true,
            startTime: true,
            endTime: true,
            durationMinutes: true,
            passingScore: true,
            status: true,
            company: { select: { name: true } },
            attempts: {
              where: { candidateId },
              select: {
                id: true,
                status: true,
                submittedAt: true,
                percentage: true,
                passed: true,
              },
              take: 1,
            },
          },
        },
      },
      orderBy: { invitedAt: 'desc' },
    });

    return invitations.map((inv) => ({
      ...inv,
      attempt: inv.assessment.attempts?.[0] ?? null,
    }));
  }

  async initAttempt(candidateId: string, invitationId: string) {
    const invitation = await this.prisma.assessmentInvitation.findUnique({
      where: { id: invitationId },
      include: { assessment: true },
    });

    if (!invitation || invitation.candidateId !== candidateId) {
      throw new ForbiddenException('Invitation not found or access denied');
    }

    const assessment = invitation.assessment;
    const now = new Date();
    if (now < assessment.startTime) {
      throw new BadRequestException('The assessment has not started yet.');
    }
    if (now > assessment.endTime) {
      throw new BadRequestException('The assessment time has expired.');
    }

    let attempt = await this.prisma.examAttempt.findUnique({
      where: {
        assessmentId_candidateId: {
          assessmentId: assessment.id,
          candidateId,
        },
      },
      include: {
        identityVerification: {
          select: {
            id: true,
            status: true,
            similarityScore: true,
            faceMatchConfidence: true,
            livenessPassed: true,
            verificationAttempts: true,
            verifiedAt: true,
            extractedIdFaceUrl: true,
            liveFaceImageUrl: true,
          },
        },
        roomVerification: true,
      },
    });

    if (!attempt) {
      attempt = await this.prisma.examAttempt.create({
        data: {
          assessmentId: assessment.id,
          candidateId,
          status: AttemptStatus.NOT_STARTED,
        },
        include: {
          identityVerification: {
            select: {
              id: true,
              status: true,
              similarityScore: true,
              faceMatchConfidence: true,
              livenessPassed: true,
              verificationAttempts: true,
              verifiedAt: true,
              extractedIdFaceUrl: true,
              liveFaceImageUrl: true,
            },
          },
          roomVerification: true,
        },
      });
    }

    return {
      attempt,
      alreadySubmitted:
        attempt.status === AttemptStatus.SUBMITTED ||
        attempt.status === AttemptStatus.AUTO_SUBMITTED ||
        attempt.status === AttemptStatus.TERMINATED,
    };
  }

  async startAttempt(candidateId: string, invitationId: string) {
    const invitation = await this.prisma.assessmentInvitation.findUnique({
      where: { id: invitationId },
      include: { assessment: true },
    });

    if (!invitation || invitation.candidateId !== candidateId) {
      throw new ForbiddenException('Invitation not found or access denied');
    }

    const assessment = invitation.assessment;

    // Server-Side Time Gate Validation
    const now = new Date();
    if (now < assessment.startTime) {
      throw new BadRequestException('The assessment has not started yet.');
    }
    if (now > assessment.endTime) {
      throw new BadRequestException('The assessment time has expired.');
    }

    const existing = await this.prisma.examAttempt.findUnique({
      where: {
        assessmentId_candidateId: {
          assessmentId: assessment.id,
          candidateId,
        },
      },
      include: {
        identityVerification: true,
      },
    });

    if (
      existing &&
      (existing.status === AttemptStatus.SUBMITTED ||
        existing.status === AttemptStatus.AUTO_SUBMITTED ||
        existing.status === AttemptStatus.TERMINATED)
    ) {
      throw new BadRequestException(
        'You have already completed and submitted this assessment.',
      );
    }

    // Server-side enforcement: require verified identity when enabled on the assessment
    if (
      assessment.identityVerificationEnabled &&
      existing?.identityVerification?.status !== VerificationStatus.VERIFIED
    ) {
      throw new ForbiddenException(
        'Identity verification (ID card & live face match) must be completed before starting the exam.',
      );
    }

    // Upsert / transition Attempt to IN_PROGRESS (preserve original startedAt on resume)
    const attempt = await this.prisma.examAttempt.upsert({
      where: {
        assessmentId_candidateId: {
          assessmentId: assessment.id,
          candidateId,
        },
      },
      update: {
        status: AttemptStatus.IN_PROGRESS,
        startedAt: existing?.startedAt ?? new Date(),
      },
      create: {
        assessmentId: assessment.id,
        candidateId,
        status: AttemptStatus.IN_PROGRESS,
        startedAt: new Date(),
      },
    });

    // Ensure initial RiskScore record exists
    await recalculateRiskScore(this.prisma, attempt.id);

    // Fetch questions to send back to candidate (ordered, without isCorrect)
    const questions = await this.prisma.question.findMany({
      where: { assessmentId: assessment.id },
      orderBy: { orderNumber: 'asc' },
      include: {
        options: {
          orderBy: { orderNumber: 'asc' },
          select: {
            id: true,
            optionText: true,
            optionLabel: true,
            orderNumber: true,
          },
        },
      },
    });

    return { attempt, questions };
  }

  async getInvitationDetails(candidateId: string, invitationId: string) {
    const invitation = await this.prisma.assessmentInvitation.findUnique({
      where: { id: invitationId },
      include: {
        assessment: {
          select: {
            id: true,
            title: true,
            description: true,
            assessmentType: true,
            instructions: true,
            durationMinutes: true,
            passingScore: true,
            maxTabSwitches: true,
            autoSubmitOnTimeout: true,
            identityVerificationEnabled: true,
            personDetectionEnabled: true,
            objectDetectionEnabled: true,
            headGazeMonitoringEnabled: true,
            browserMonitoringEnabled: true,
            fullscreenMonitoringEnabled: true,
            copyPasteMonitoringEnabled: true,
            allowedMaterials: true,
            prohibitedMaterials: true,
            examDate: true,
            startTime: true,
            endTime: true,
          },
        },
      },
    });

    if (!invitation || invitation.candidateId !== candidateId) {
      throw new ForbiddenException('Invitation not found or access denied');
    }

    const existingAttempt = await this.prisma.examAttempt.findUnique({
      where: {
        assessmentId_candidateId: {
          assessmentId: invitation.assessment.id,
          candidateId,
        },
      },
      include: {
        identityVerification: {
          select: {
            id: true,
            status: true,
            similarityScore: true,
            faceMatchConfidence: true,
            livenessPassed: true,
            verificationAttempts: true,
            verifiedAt: true,
            extractedIdFaceUrl: true,
            liveFaceImageUrl: true,
          },
        },
        roomVerification: true,
      },
    });

    return {
      ...invitation,
      attempt: existingAttempt,
    };
  }

  async saveAnswers(
    candidateId: string,
    attemptId: string,
    dto: SaveAnswersDto,
  ) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
    });

    if (!attempt || attempt.candidateId !== candidateId) {
      throw new ForbiddenException('Attempt not found or access denied');
    }

    if (attempt.status !== AttemptStatus.IN_PROGRESS) {
      throw new BadRequestException(
        'Cannot save answers. Attempt is not in progress.',
      );
    }

    // Only persist answers for real questions belonging to this assessment
    const validQuestions = await this.prisma.question.findMany({
      where: { assessmentId: attempt.assessmentId },
      select: { id: true },
    });
    const validQuestionIds = new Set(validQuestions.map((q) => q.id));

    const filteredAnswers = (dto.answers || []).filter((ans) =>
      validQuestionIds.has(ans.questionId),
    );

    const upsertPromises = filteredAnswers.map(async (ans) => {
      return this.prisma.candidateAnswer.upsert({
        where: {
          attemptId_questionId: {
            attemptId,
            questionId: ans.questionId,
          },
        },
        update: {
          selectedOptionId: ans.selectedOptionId ?? null,
          textAnswer: ans.textAnswer ?? null,
          codeAnswer: ans.codeAnswer ?? null,
          status: AnswerStatus.ANSWERED,
          answeredAt: new Date(),
        },
        create: {
          attemptId,
          questionId: ans.questionId,
          selectedOptionId: ans.selectedOptionId ?? null,
          textAnswer: ans.textAnswer ?? null,
          codeAnswer: ans.codeAnswer ?? null,
          status: AnswerStatus.ANSWERED,
          answeredAt: new Date(),
        },
      });
    });

    await Promise.all(upsertPromises);

    return { message: 'Answers saved successfully', savedCount: filteredAnswers.length };
  }

  async submitAttempt(candidateId: string, attemptId: string) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: {
        assessment: {
          include: {
            company: true,
            questions: {
              include: {
                options: true,
              },
            },
          },
        },
        answers: true,
      },
    });

    if (!attempt || attempt.candidateId !== candidateId) {
      throw new ForbiddenException('Attempt not found or access denied');
    }

    // Auto-grade MCQ questions and compute overall score
    const answerByQuestionId = new Map(
      attempt.answers.map((a) => [a.questionId, a]),
    );
    let totalMarks = 0;
    let earnedMarks = 0;

    for (const q of attempt.assessment.questions) {
      totalMarks += q.marks;
      const ans = answerByQuestionId.get(q.id);
      if (!ans) continue;

      if (q.questionType === 'MCQ' && ans.selectedOptionId) {
        const chosenOpt = q.options.find((o) => o.id === ans.selectedOptionId);
        const marksObtained = chosenOpt?.isCorrect ? q.marks : 0;
        earnedMarks += marksObtained;
        await this.prisma.candidateAnswer.update({
          where: { id: ans.id },
          data: { marksObtained },
        });
      }
    }

    const percentage =
      totalMarks > 0
        ? Number(((earnedMarks / totalMarks) * 100).toFixed(2))
        : null;
    const passed =
      percentage !== null
        ? percentage >= attempt.assessment.passingScore
        : null;

    // Recalculate final proctoring risk score before locking the attempt
    const riskScore = await recalculateRiskScore(this.prisma, attemptId);

    const updatedAttempt = await this.prisma.examAttempt.update({
      where: { id: attemptId },
      data: {
        status: AttemptStatus.SUBMITTED,
        submittedAt: attempt.submittedAt ?? new Date(),
        score: earnedMarks,
        totalMarks,
        percentage,
        passed,
      },
      include: {
        candidate: { include: { user: true } },
        assessment: { include: { company: true } },
        identityVerification: {
          select: {
            status: true,
            similarityScore: true,
            faceMatchConfidence: true,
            livenessPassed: true,
            verifiedAt: true,
          },
        },
        roomVerification: true,
        riskScore: true,
      },
    });

    // Notify Candidate (idempotent check via referenceId)
    await this.notificationsService.createNotification(
      updatedAttempt.candidate.userId,
      'Test Submitted',
      `You have successfully submitted ${updatedAttempt.assessment.title}.`,
      NotificationType.SUCCESS,
      `submission_${updatedAttempt.id}`,
    );

    // Notify Company Admin
    await this.notificationsService.createNotification(
      updatedAttempt.assessment.company.userId,
      'Candidate Test Submission',
      `${updatedAttempt.candidate.user.firstName} ${updatedAttempt.candidate.user.lastName} submitted ${updatedAttempt.assessment.title} (Risk: ${riskScore.riskLevel}).`,
      NotificationType.INFO,
      `company_sub_${updatedAttempt.id}`,
    );

    return updatedAttempt;
  }
}
