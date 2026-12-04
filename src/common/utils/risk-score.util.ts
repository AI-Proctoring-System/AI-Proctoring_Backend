import { PrismaService } from '../../prisma/prisma.service';
import { ProctoringEventSeverity, RiskLevel } from '@prisma/client';

const INFORMATIONAL_EVENTS = new Set([
  'IDENTITY_VERIFIED',
  'ROOM_VERIFIED',
]);

export async function recalculateRiskScore(
  prisma: PrismaService,
  attemptId: string,
) {
  const events = await prisma.proctoringEvent.findMany({
    where: { attemptId },
    select: {
      id: true,
      eventType: true,
      severity: true,
    },
  });

  let lowEvents = 0;
  let mediumEvents = 0;
  let highEvents = 0;
  let criticalEvents = 0;
  let rawScore = 0;

  for (const ev of events) {
    if (INFORMATIONAL_EVENTS.has(ev.eventType)) {
      continue;
    }
    switch (ev.severity) {
      case ProctoringEventSeverity.CRITICAL:
        criticalEvents += 1;
        rawScore += 45;
        break;
      case ProctoringEventSeverity.HIGH:
        highEvents += 1;
        rawScore += 25;
        break;
      case ProctoringEventSeverity.MEDIUM:
        mediumEvents += 1;
        rawScore += 12;
        break;
      case ProctoringEventSeverity.LOW:
      default:
        lowEvents += 1;
        rawScore += 4;
        break;
    }
  }

  const totalViolationEvents =
    lowEvents + mediumEvents + highEvents + criticalEvents;
  const normalizedScore = Math.min(1, Number((rawScore / 100).toFixed(4)));

  let riskLevel: RiskLevel = RiskLevel.LOW;
  if (rawScore >= 55 || criticalEvents >= 1) {
    riskLevel = RiskLevel.HIGH;
  } else if (rawScore >= 20 || highEvents >= 2) {
    riskLevel = RiskLevel.MEDIUM;
  }

  const flaggedForReview = riskLevel !== RiskLevel.LOW;

  return prisma.riskScore.upsert({
    where: { attemptId },
    update: {
      rawScore,
      normalizedScore,
      riskLevel,
      flaggedForReview,
      totalEvents: totalViolationEvents,
      lowEvents,
      mediumEvents,
      highEvents,
      criticalEvents,
      calculatedAt: new Date(),
    },
    create: {
      attemptId,
      rawScore,
      normalizedScore,
      riskLevel,
      flaggedForReview,
      totalEvents: totalViolationEvents,
      lowEvents,
      mediumEvents,
      highEvents,
      criticalEvents,
    },
  });
}
