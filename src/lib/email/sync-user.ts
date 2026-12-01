import { prisma } from "@/lib/prisma";
import { fetchRecentMessages } from "./fetchers";
import { MailAuthError, MailConfigError, MailProvider, MAIL_PROVIDERS } from "./oauth";
import { processAndSyncEmails, SyncResult } from "./sync-engine";

export interface UserSyncOutcome {
  result: SyncResult;
  errors: Array<{ provider: MailProvider; message: string; reconnect: boolean }>;
  syncedProviders: MailProvider[];
  /** Messages fetched and saved (or recorded as skipped) this run. */
  fetched: number;
  /** The per-sync cap or a rate limit stopped the run early; syncing again picks up the rest. */
  moreRemaining: boolean;
  /** A persistent rate limit stopped at least one inbox early. */
  rateLimited: boolean;
  /** Another sync for this user was already running, so this one did nothing. */
  alreadyRunning: boolean;
}

const EMPTY: SyncResult = {
  totalProcessed: 0,
  newApplicationsCreated: 0,
  stagesUpdated: 0,
  needsReviewCount: 0,
  duplicatesSkipped: 0,
  unrelatedSkipped: 0,
};

/** A sync lock older than this is treated as abandoned (e.g. a crashed or timed-out run). */
const SYNC_LOCK_TTL_MS = 5 * 60 * 1000;

/** Claims the user's sync lock. Returns the claim time, or null if another sync holds it. */
async function claimSyncLock(userId: string): Promise<Date | null> {
  const now = new Date();
  // One conditional update, so two concurrent requests can't both claim it.
  const { count } = await prisma.user.updateMany({
    where: {
      id: userId,
      OR: [
        { emailSyncStartedAt: null },
        { emailSyncStartedAt: { lt: new Date(now.getTime() - SYNC_LOCK_TTL_MS) } },
      ],
    },
    data: { emailSyncStartedAt: now },
  });
  return count === 1 ? now : null;
}

async function releaseSyncLock(userId: string, claimedAt: Date) {
  // Only clear our own claim, in case it expired and another sync took over.
  await prisma.user
    .updateMany({ where: { id: userId, emailSyncStartedAt: claimedAt }, data: { emailSyncStartedAt: null } })
    .catch((err) => console.error(`Could not release inbox sync lock for ${userId}:`, err));
}

/**
 * Pulls recent mail from every connected inbox for a user and classifies it.
 * Looks back 30 days by default, which the first sync after connecting,
 * "Sync Now" and the daily cron all use.
 */
export async function syncUserInboxes(userId: string, daysBack = 30): Promise<UserSyncOutcome> {
  const outcome: UserSyncOutcome = {
    result: { ...EMPTY },
    errors: [],
    syncedProviders: [],
    fetched: 0,
    moreRemaining: false,
    rateLimited: false,
    alreadyRunning: false,
  };

  const claimedAt = await claimSyncLock(userId);
  if (!claimedAt) {
    outcome.alreadyRunning = true;
    return outcome;
  }

  try {
    const accounts = await prisma.account.findMany({
      where: { userId, provider: { in: MAIL_PROVIDERS } },
      select: { provider: true },
    });

    for (const { provider } of accounts) {
      const p = provider as MailProvider;
      const name = p === "gmail" ? "Gmail" : "Outlook";
      try {
        const since = new Date(Date.now() - daysBack * 24 * 3600 * 1000);
        const where = { userId, provider: p, date: { gte: since } };
        const select = { messageId: true } as const;
        // Stored events and skipped (unrelated) mail are both excluded from fetching.
        const [known, skipped] = await Promise.all([
          prisma.emailEvent.findMany({ where, select }),
          prisma.skippedEmail.findMany({ where, select }),
        ]);

        // Each batch is classified and saved as soon as it arrives, so an early
        // stop keeps everything fetched before it.
        const summary = await fetchRecentMessages(
          userId,
          p,
          async (messages) => {
            const r = await processAndSyncEmails(userId, messages);
            for (const key of Object.keys(outcome.result) as Array<keyof SyncResult>) {
              outcome.result[key] += r[key];
            }
            // Counted as each batch is saved, so a later failure still reports it.
            outcome.fetched += messages.length;
          },
          daysBack,
          new Set([...known, ...skipped].map((e) => e.messageId))
        );

        outcome.syncedProviders.push(p);
        if (summary.moreRemaining) outcome.moreRemaining = true;
        if (summary.rateLimited) {
          outcome.rateLimited = true;
          console.warn(`Inbox sync for ${p} stopped early: rate limited after ${summary.fetched} messages`);
        }
      } catch (err) {
        const reconnect = err instanceof MailAuthError;
        console.error(`Inbox sync failed for ${p}:`, err);
        outcome.errors.push({
          provider: p,
          reconnect,
          message: reconnect
            ? `${name} access expired. Please reconnect.`
            : err instanceof MailConfigError
              ? `${name} sync is unavailable: the ${name} API is not enabled for this app.`
              : `Could not sync ${name} right now. Try again shortly.`,
        });
      }
    }
  } finally {
    await releaseSyncLock(userId, claimedAt);
  }

  return outcome;
}
