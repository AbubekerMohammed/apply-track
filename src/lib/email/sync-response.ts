import { NextResponse } from "next/server";
import type { UserSyncOutcome } from "./sync-user";

/** Seconds the client waits before syncing again, by why the last run stopped. */
export const RETRY_AFTER_CAP_SECONDS = 5;
export const RETRY_AFTER_RATE_LIMIT_SECONDS = 60;
export const RETRY_AFTER_ALREADY_RUNNING_SECONDS = 15;

/**
 * How long to wait before the next round, or undefined when the inbox is fully
 * synced. A rate limit needs Gmail's per-minute quota to recover; a run that
 * stopped at the per-sync cap can continue almost at once.
 */
export function retryAfterSeconds(
  outcome: Pick<UserSyncOutcome, "moreRemaining" | "rateLimited">
): number | undefined {
  if (!outcome.moreRemaining) return undefined;
  return outcome.rateLimited ? RETRY_AFTER_RATE_LIMIT_SECONDS : RETRY_AFTER_CAP_SECONDS;
}

/** Turns a sync outcome into the /api/email/sync response. */
export function syncResponse(outcome: UserSyncOutcome) {
  if (outcome.alreadyRunning) {
    return NextResponse.json(
      {
        error: "A sync is already running. Try again in a minute.",
        alreadyRunning: true,
        retryAfterSeconds: RETRY_AFTER_ALREADY_RUNNING_SECONDS,
      },
      { status: 409, headers: { "Retry-After": String(RETRY_AFTER_ALREADY_RUNNING_SECONDS) } }
    );
  }

  if (outcome.syncedProviders.length === 0 && outcome.errors.length === 0) {
    return NextResponse.json(
      { error: "No inbox connected. Connect Gmail or Outlook first." },
      { status: 400 }
    );
  }

  // 502 only when nothing could be synced at all. A run stopped early by the
  // cap or a rate limit is a success with moreRemaining set, and one that saved
  // some batches before failing returns them alongside its errors.
  if (outcome.syncedProviders.length === 0 && outcome.fetched === 0) {
    return NextResponse.json(
      { error: outcome.errors.map((e) => e.message).join(" "), errors: outcome.errors },
      { status: 502 }
    );
  }

  const retryAfter = retryAfterSeconds(outcome);
  return NextResponse.json({
    success: true,
    ...outcome,
    ...(retryAfter !== undefined && { retryAfterSeconds: retryAfter }),
  });
}
