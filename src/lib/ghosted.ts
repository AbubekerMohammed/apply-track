import { prisma } from "@/lib/prisma";

export interface AutoGhostResult {
  markedCount: number;
  applications: Array<{
    id: string;
    company: string;
    role: string;
    dateApplied: Date;
    previousStage: string;
  }>;
}

const GHOST_AFTER_DAYS = 30;

/** Stages an application only reaches once the company has replied. */
const HEARD_BACK_STAGES = ["Assessment", "Recruiter Call", "Interviewing", "Offer", "Rejected"];

/** Emails that count as a reply. An automatic "we got your application" does not. */
const HEARD_BACK_EMAILS = [
  "assessment_invite",
  "recruiter_outreach",
  "interview_invite",
  "offer",
  "rejection",
];

/**
 * Marks a user's applications as "Ghosted" when they were submitted 30+ days
 * ago and the user never heard back.
 */
export async function autoMarkGhostedApplications(userId: string): Promise<AutoGhostResult> {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - GHOST_AFTER_DAYS);

  const neverHeardBack = {
    userId,
    stage: "Applied",
    dateApplied: { lte: cutoff },
    emailEvents: { none: { classification: { in: HEARD_BACK_EMAILS } } },
    stageHistory: {
      none: {
        OR: [
          { toStage: { in: HEARD_BACK_STAGES } },
          // Moved out of Ghosted by the user: don't undo their choice every day.
          { fromStage: "Ghosted" },
        ],
      },
    },
  };

  const candidateApps = await prisma.application.findMany({
    where: neverHeardBack,
    select: {
      id: true,
      company: true,
      role: true,
      stage: true,
      dateApplied: true,
    },
  });

  if (candidateApps.length === 0) {
    return { markedCount: 0, applications: [] };
  }

  const affectedApps: AutoGhostResult["applications"] = [];

  for (const app of candidateApps) {
    const marked = await prisma.$transaction(async (tx) => {
      // Re-check in the write itself, in case a reply arrived since the read.
      const { count } = await tx.application.updateMany({
        where: { ...neverHeardBack, id: app.id },
        data: { stage: "Ghosted" },
      });
      if (count === 0) return false;

      await tx.stageHistory.create({
        data: {
          applicationId: app.id,
          fromStage: app.stage,
          toStage: "Ghosted",
          notes: `Auto-marked as Ghosted: No response after ${GHOST_AFTER_DAYS} days (Applied on ${app.dateApplied.toISOString().split("T")[0]})`,
        },
      });
      return true;
    });
    if (!marked) continue;

    affectedApps.push({
      id: app.id,
      company: app.company,
      role: app.role,
      dateApplied: app.dateApplied,
      previousStage: app.stage,
    });
  }

  return {
    markedCount: affectedApps.length,
    applications: affectedApps,
  };
}
