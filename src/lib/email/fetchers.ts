import { NormalizedEmailMessage } from "./email-provider";
import { getValidAccessToken, MailAuthError, MailConfigError, MailProvider } from "./oauth";

// Safety limit on how many matching Gmail IDs to list (10 pages of 500, 50 quota
// units). The whole window is listed so the oldest unseen messages are reachable
// however many newer ones there are; listing is cheap compared with fetching.
const GMAIL_MAX_LISTED = 5000;
// Message fetches per sync. Anything beyond this is picked up by the next sync,
// because already-processed IDs are skipped.
const GMAIL_MAX_FETCHES_PER_SYNC = 150;
// messages.get costs 5 quota units, so 5 fetches every 500 ms (~10/second) is
// ~3,000 units/minute: half of Gmail's 6,000 units/minute/user quota, leaving
// room for another sync or the live site.
const GMAIL_BATCH_SIZE = 5;
const GMAIL_BATCH_INTERVAL_MS = 500;
const OUTLOOK_MAX_MESSAGES = 1000;

// Narrow Gmail results to likely job-search mail so we don't read the whole inbox.
const GMAIL_KEYWORD_QUERY = [
  "{",
  '"thank you for applying"',
  '"thanks for applying"',
  '"your application"',
  '"thank you for your interest"',
  '"next steps"',
  "application",
  "applied",
  "interview",
  "assessment",
  "recruiter",
  "offer",
  "candidate",
  "position",
  "unfortunately",
  "hackerrank",
  "codesignal",
  "codility",
  "hirevue",
  "greenhouse",
  "lever",
  "workday",
  "ashby",
  "icims",
  "smartrecruiters",
  "jobvite",
  "}",
  "-category:promotions",
].join(" ");

// LinkedIn Easy Apply and Indeed confirmations often land in the Social or
// Promotions tabs, so they get their own query.
const GMAIL_JOB_BOARD_QUERY = "from:(jobs-noreply@linkedin.com OR indeed.com OR indeedemail.com)";

// 403 reasons that mean the user's grant is missing or broken, so reconnecting helps.
// Google uses insufficientPermissions/authError; Graph uses the access-denied codes.
const AUTH_REASONS = new Set([
  "insufficientPermissions",
  "authError",
  "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
  "ErrorAccessDenied",
  "Authorization_RequestDenied",
]);
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "RATE_LIMIT_EXCEEDED"]);
const CONFIG_REASONS = new Set(["accessNotConfigured", "SERVICE_DISABLED"]);

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;

interface ApiError {
  message: string;
  reasons: string[];
}

/**
 * Pulls the message and every machine-readable reason out of an error body.
 * Google: { error: { message, status, errors: [{ reason }], details: [{ reason }] } }
 * Graph:  { error: { code, message } }
 */
async function readApiError(res: Response): Promise<ApiError> {
  const text = await res.text().catch(() => "");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { message: text.slice(0, 300) || res.statusText, reasons: [] };
  }
  const err = (body as { error?: unknown })?.error;
  if (typeof err === "string") return { message: err, reasons: [err] };
  const e = (err ?? {}) as {
    message?: string;
    status?: string;
    code?: unknown;
    errors?: Array<{ reason?: string }>;
    details?: Array<{ reason?: string }>;
  };
  const reasons = [
    ...(e.errors ?? []).map((x) => x.reason),
    ...(e.details ?? []).map((x) => x.reason),
    e.status,
    typeof e.code === "string" ? e.code : undefined,
  ].filter((r): r is string => Boolean(r));
  return { message: e.message || res.statusText, reasons };
}

function retryDelayMs(res: Response, attempt: number) {
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
    if (ms >= 0) return Math.min(ms, MAX_DELAY_MS);
  }
  const backoff = BASE_DELAY_MS * 2 ** attempt;
  return Math.min(backoff + Math.random() * backoff * 0.5, MAX_DELAY_MS);
}

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true }
    );
  });
}

/** The provider kept rate limiting after every retry. Messages saved before it are kept. */
export class MailRateLimitError extends Error {}

export async function getJson(url: string, accessToken: string, signal?: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
      signal,
    });
    if (res.ok) return res.json();

    const { message, reasons } = await readApiError(res);
    const has = (set: Set<string>) => reasons.some((r) => set.has(r));
    const detail = `${res.status}${reasons.length ? ` ${reasons.join("/")}` : ""}: ${message}`;
    const endpoint = new URL(url).pathname;

    const retryable = res.status === 429 || (res.status === 403 && has(RATE_LIMIT_REASONS));
    if (retryable && attempt < MAX_RETRIES) {
      const delay = retryDelayMs(res, attempt);
      console.warn(
        `Mail API rate limited on ${endpoint} (${detail}); retry ${attempt + 1}/${MAX_RETRIES} in ${Math.round(delay)}ms`
      );
      await sleep(delay, signal);
      continue;
    }

    console.error(`Mail API request failed on ${endpoint} (${detail})`);

    if (res.status === 401 || (res.status === 403 && has(AUTH_REASONS))) {
      throw new MailAuthError(`Mailbox access was revoked or expired. Please reconnect. (${detail})`);
    }
    if (res.status === 403 && has(CONFIG_REASONS)) {
      throw new MailConfigError(`Gmail API is not enabled for this app. (${detail})`);
    }
    if (retryable) {
      throw new MailRateLimitError(`Mail API rate limit persisted after ${MAX_RETRIES} retries (${detail})`);
    }
    throw new Error(`Mail API request failed (${detail})`);
  }
}

/** Lists matching IDs newest first, following pages up to `limit`. */
async function listGmailIds(accessToken: string, query: string, limit: number) {
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const list = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
    list.searchParams.set("q", query);
    list.searchParams.set("maxResults", String(Math.min(500, limit - ids.length)));
    if (pageToken) list.searchParams.set("pageToken", pageToken);
    const page = await getJson(list.toString(), accessToken);
    for (const m of page.messages ?? []) ids.push(m.id);
    pageToken = page.nextPageToken;
  } while (pageToken && ids.length < limit);
  return { ids, truncated: Boolean(pageToken) };
}

/** Clock used to pace Gmail batches; tests replace it to avoid real waits. */
export const pacing = {
  sleep: (ms: number) => sleep(ms),
  now: () => Date.now(),
};

/** Called with each batch as soon as it's fetched, so progress is saved even if a later batch fails. */
export type BatchHandler = (messages: NormalizedEmailMessage[]) => Promise<void>;

export interface FetchSummary {
  /** Messages fetched and handed to the batch handler. */
  fetched: number;
  /** The per-sync cap or a rate limit stopped the run before every matching message was fetched. */
  moreRemaining: boolean;
  /** Stopped early because the provider kept rate limiting. */
  rateLimited: boolean;
}

export async function fetchGmailMessages(
  accessToken: string,
  daysBack: number,
  skipIds: Set<string>,
  onBatch: BatchHandler,
  deps: { sleep: (ms: number) => Promise<void>; now: () => number } = pacing
): Promise<FetchSummary> {
  // One combined query, so Gmail returns a single list in date order. (Two
  // separate lists can't be merged by date without fetching every message.)
  const query = `newer_than:${daysBack}d ((${GMAIL_KEYWORD_QUERY}) OR (${GMAIL_JOB_BOARD_QUERY}))`;
  let listed: Awaited<ReturnType<typeof listGmailIds>>;
  try {
    listed = await listGmailIds(accessToken, query, GMAIL_MAX_LISTED);
  } catch (err) {
    if (err instanceof MailRateLimitError) return { fetched: 0, moreRemaining: true, rateLimited: true };
    throw err;
  }
  if (listed.truncated) {
    console.warn(`Gmail listing hit ${GMAIL_MAX_LISTED} matches; older messages in the window are skipped`);
  }

  // Gmail lists newest first. Fetch oldest first so a confirmation is saved before
  // the rejection or interview invite that follows it, including across syncs
  // when the per-sync cap leaves a backlog.
  const pending = [...listed.ids].reverse().filter((id) => !skipIds.has(id));
  const ids = pending.slice(0, GMAIL_MAX_FETCHES_PER_SYNC);

  let fetched = 0;
  for (let i = 0; i < ids.length; i += GMAIL_BATCH_SIZE) {
    const batchStart = deps.now();
    let batch: GmailMessage[];
    try {
      batch = await fetchGmailBatch(accessToken, ids.slice(i, i + GMAIL_BATCH_SIZE));
    } catch (err) {
      // Earlier batches are already saved; the rest is fetched on the next sync.
      if (err instanceof MailRateLimitError) {
        return { fetched, moreRemaining: true, rateLimited: true };
      }
      throw err;
    }

    await onBatch(batch.map(toGmailMessage));
    fetched += batch.length;

    if (i + GMAIL_BATCH_SIZE < ids.length) {
      const wait = batchStart + GMAIL_BATCH_INTERVAL_MS - deps.now();
      if (wait > 0) await deps.sleep(wait);
    }
  }
  return { fetched, moreRemaining: pending.length > fetched, rateLimited: false };
}

/**
 * Fetches one batch in parallel. The first failure cancels the rest of the
 * batch, and we wait for them to settle so no request outlives the sync.
 */
async function fetchGmailBatch(accessToken: string, ids: string[]): Promise<GmailMessage[]> {
  const controller = new AbortController();
  const requests = ids.map((id) => {
    const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}`);
    url.searchParams.set("format", "metadata");
    for (const h of ["Subject", "From", "Date"]) url.searchParams.append("metadataHeaders", h);
    return getJson(url.toString(), accessToken, controller.signal).catch((err) => {
      controller.abort(err);
      throw err;
    });
  });
  const settled = await Promise.allSettled(requests);
  // Report the error that caused the abort, not the abort itself.
  const failure = settled.find((r) => r.status === "rejected");
  if (failure) throw controller.signal.reason ?? failure.reason;
  return settled.map((r) => (r as PromiseFulfilledResult<GmailMessage>).value);
}

interface GmailMessage {
  id: string;
  threadId?: string;
  internalDate?: string;
  snippet?: string;
  payload?: { headers?: Array<{ name: string; value: string }> };
}

function toGmailMessage(msg: GmailMessage): NormalizedEmailMessage {
  const headers = msg.payload?.headers ?? [];
  const header = (name: string) =>
    headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
  return {
    provider: "gmail",
    messageId: msg.id,
    threadId: msg.threadId,
    date: msg.internalDate ? new Date(Number(msg.internalDate)) : new Date(header("Date")),
    sender: header("From"),
    subject: header("Subject") || "(no subject)",
    snippet: decodeEntities(msg.snippet ?? ""),
  };
}

/** Outlook messages are handed to the batch handler this many at a time, oldest first. */
const OUTLOOK_BATCH_SIZE = 50;

export async function fetchOutlookMessages(
  accessToken: string,
  daysBack: number,
  skipIds: Set<string>,
  onBatch: BatchHandler
): Promise<FetchSummary> {
  const since = new Date(Date.now() - daysBack * 24 * 3600 * 1000).toISOString();

  const url = new URL("https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages");
  url.searchParams.set("$filter", `receivedDateTime ge ${since}`);
  url.searchParams.set("$orderby", "receivedDateTime desc");
  url.searchParams.set("$select", "id,conversationId,receivedDateTime,from,subject,bodyPreview");
  url.searchParams.set("$top", "100");

  const messages: NormalizedEmailMessage[] = [];
  let scanned = 0;
  let next: string | undefined = url.toString();
  // Outlook can't keyword-filter alongside a date filter, so page through the
  // window (metadata only) and let the classifier discard unrelated mail.
  // Pages arrive newest first, so collect them all before saving anything:
  // saving page by page would file an interview invite before the
  // confirmation on the next page that creates its application.
  while (next && scanned < OUTLOOK_MAX_MESSAGES) {
    let page;
    try {
      page = await getJson(next, accessToken);
    } catch (err) {
      // Nothing saved yet; the next sync starts over.
      if (err instanceof MailRateLimitError) return { fetched: 0, moreRemaining: true, rateLimited: true };
      throw err;
    }
    for (const m of page.value ?? []) {
      scanned++;
      if (skipIds.has(m.id)) continue;
      const from = m.from?.emailAddress;
      messages.push({
        provider: "outlook",
        messageId: m.id,
        threadId: m.conversationId,
        date: new Date(m.receivedDateTime),
        sender: from ? `${from.name ?? ""} <${from.address ?? ""}>`.trim() : "",
        subject: m.subject || "(no subject)",
        snippet: m.bodyPreview ?? "",
      });
    }
    next = page["@odata.nextLink"];
  }

  messages.sort((a, b) => a.date.getTime() - b.date.getTime());
  for (let i = 0; i < messages.length; i += OUTLOOK_BATCH_SIZE) {
    await onBatch(messages.slice(i, i + OUTLOOK_BATCH_SIZE));
  }
  const fetched = messages.length;
  // Outlook re-scans the window from the newest message every run, so hitting the
  // scan cap isn't a backlog that another click would work through.
  return { fetched, moreRemaining: false, rateLimited: false };
}

function decodeEntities(text: string) {
  return text
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Fetches recent job-search mail from one connected inbox, handing it to
 * `onBatch` a batch at a time. `skipIds` holds message IDs already processed,
 * which aren't fetched again. A persistent rate limit stops the fetch early
 * (see `rateLimited`) instead of throwing, keeping batches already handled.
 */
export async function fetchRecentMessages(
  userId: string,
  provider: MailProvider,
  onBatch: BatchHandler,
  daysBack = 30,
  skipIds: Set<string> = new Set()
): Promise<FetchSummary> {
  const { accessToken } = await getValidAccessToken(userId, provider);
  return provider === "gmail"
    ? fetchGmailMessages(accessToken, daysBack, skipIds, onBatch)
    : fetchOutlookMessages(accessToken, daysBack, skipIds, onBatch);
}
