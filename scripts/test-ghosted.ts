/**
 * Checks the 30-day "Ghosted" rule against a local database:
 *   DATABASE_URL=postgresql://... npx tsx scripts/test-ghosted.ts
 */
import { prisma } from "../src/lib/prisma";
import { autoMarkGhostedApplications } from "../src/lib/ghosted";

const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

interface Case {
  name: string;
  ghosted: boolean;
  days: number;
  stage?: string;
  history?: Array<[from: string | null, to: string]>;
  email?: string;
}

const CASES: Case[] = [
  { name: "applied 31 days ago, no reply", ghosted: true, days: 31 },
  { name: "applied 29 days ago, no reply", ghosted: false, days: 29 },
  { name: "only an application confirmation", ghosted: true, days: 40, email: "application_confirmation" },
  { name: "only the initial history entry", ghosted: true, days: 40, history: [[null, "Applied"]] },
  ...["assessment_invite", "recruiter_outreach", "interview_invite", "offer", "rejection"].map((email) => ({
    name: `has ${email} email`, ghosted: false, days: 40, email,
  })),
  ...["Assessment", "Recruiter Call", "Interviewing", "Offer", "Rejected"].map((stage) => ({
    name: `in ${stage}`, ghosted: false, days: 40, stage,
  })),
  { name: "moved back to Applied after a call", ghosted: false, days: 40, history: [["Applied", "Recruiter Call"], ["Recruiter Call", "Applied"]] },
  { name: "user moved it out of Ghosted", ghosted: false, days: 40, history: [["Applied", "Ghosted"], ["Ghosted", "Applied"]] },
];

async function main() {
  const host = new URL(process.env.DATABASE_URL ?? "").hostname;
  if (host !== "localhost" && host !== "127.0.0.1") throw new Error("Local databases only");

  let failed = 0;
  const check = (ok: boolean, name: string) => {
    console.log(`${ok ? "✅ PASS" : "❌ FAIL"}: ${name}`);
    if (!ok) failed++;
  };

  const stamp = Date.now();
  const user = await prisma.user.create({ data: { email: `ghost-${stamp}@example.com` } });
  const other = await prisma.user.create({ data: { email: `ghost-other-${stamp}@example.com` } });
  try {
    const ids: string[] = [];
    for (const [i, c] of CASES.entries()) {
      const app = await prisma.application.create({
        data: {
          userId: user.id, company: c.name, role: "Engineer", stage: c.stage ?? "Applied", dateApplied: daysAgo(c.days),
          stageHistory: { create: (c.history ?? []).map(([fromStage, toStage]) => ({ fromStage, toStage })) },
          emailEvents: c.email
            ? { create: { userId: user.id, provider: "gmail", messageId: `${stamp}-${i}`, date: daysAgo(1), sender: "a@b.c", subject: "s", snippet: "s", classification: c.email } }
            : undefined,
        },
      });
      ids.push(app.id);
    }
    const otherApp = await prisma.application.create({
      data: { userId: other.id, company: "x", role: "y", dateApplied: daysAgo(40) },
    });

    const expected = CASES.filter((c) => c.ghosted).length;
    const first = await autoMarkGhostedApplications(user.id);
    check(first.markedCount === expected, `marks exactly ${expected}`);
    for (const [i, c] of CASES.entries()) {
      const app = await prisma.application.findUniqueOrThrow({ where: { id: ids[i] }, include: { stageHistory: true } });
      const want = c.ghosted ? "Ghosted" : (c.stage ?? "Applied");
      const autoEntries = app.stageHistory.filter((h) => h.notes?.startsWith("Auto-marked")).length;
      check(app.stage === want && autoEntries === (c.ghosted ? 1 : 0), `${c.name} -> ${want}`);
    }
    const untouched = await prisma.application.findUniqueOrThrow({ where: { id: otherApp.id } });
    check(untouched.stage === "Applied", "other users are untouched");
    check((await autoMarkGhostedApplications(user.id)).markedCount === 0, "second run marks nothing");
  } finally {
    await prisma.user.deleteMany({ where: { id: { in: [user.id, other.id] } } });
    await prisma.$disconnect();
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
