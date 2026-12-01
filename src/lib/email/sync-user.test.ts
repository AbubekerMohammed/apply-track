import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";

// The Prisma client only needs a URL to construct; every query below is mocked.
process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test";

type SyncUser = typeof import("./sync-user");
type Fetchers = typeof import("./fetchers");
let syncUserInboxes: SyncUser["syncUserInboxes"];
let pacing: Fetchers["pacing"];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;

before(async () => {
  ({ syncUserInboxes } = await import("./sync-user"));
  ({ pacing } = await import("./fetchers"));
  ({ prisma } = await import("@/lib/prisma"));
});

// Prisma delegates expose their methods through a proxy, which mock.method
// rejects, so stub by assignment and restore after each test.
const restores: Array<() => void> = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stub(target: any, name: string, impl: (...args: any[]) => unknown) {
  const original = target[name];
  target[name] = impl;
  restores.push(() => {
    target[name] = original;
  });
}

/** In-memory stand-in for the tables the sync touches. */
function fakeDb(opts: { lockedAt?: Date; skipped?: string[] } = {}) {
  const db = {
    lockedAt: opts.lockedAt ?? null as Date | null,
    events: [] as Array<{ messageId: string; classification: string }>,
    skipped: [...(opts.skipped ?? [])],
    /** Message IDs per save, in order: one entry per processAndSyncEmails batch. */
    saves: [] as string[][],
    applications: [] as Array<{ id: string; company: string; role: string; stage: string; updatedAt: Date }>,
  };

  stub(prisma.user, "updateMany", async ({ where, data }: { where: { OR?: unknown; emailSyncStartedAt?: Date }; data: { emailSyncStartedAt: Date | null } }) => {
    if (where.OR) {
      const stale = db.lockedAt && Date.now() - db.lockedAt.getTime() > 5 * 60 * 1000;
      if (db.lockedAt && !stale) return { count: 0 };
      db.lockedAt = data.emailSyncStartedAt;
      return { count: 1 };
    }
    if (db.lockedAt?.getTime() !== where.emailSyncStartedAt?.getTime()) return { count: 0 };
    db.lockedAt = data.emailSyncStartedAt;
    return { count: 1 };
  });
  stub(prisma.account, "findMany", async () => [{ provider: "gmail" }]);
  stub(prisma.account, "findFirst", async () => ({
    access_token: "token",
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    providerAccountId: "me@example.com",
  }));
  stub(prisma.emailEvent, "findMany", async () =>
    db.events.map((e) => ({ provider: "gmail", messageId: e.messageId }))
  );
  stub(prisma.skippedEmail, "findMany", async () => db.skipped.map((messageId) => ({ messageId })));
  stub(prisma.emailEvent, "findFirst", async () => null);
  stub(prisma.application, "findMany", async () => db.applications);
  stub(prisma.application, "create", async ({ data }: { data: { company: string; role: string } }) => {
    const app = { id: `app${db.applications.length}`, company: data.company, role: data.role, stage: "Applied", updatedAt: new Date() };
    db.applications.push(app);
    return app;
  });
  stub(prisma.application, "update", async () => ({}));

  let current: string[] = [];
  const flush = () => {
    if (current.length) db.saves.push(current);
    current = [];
  };
  stub(prisma.emailEvent, "create", async ({ data }: { data: { messageId: string; classification: string } }) => {
    db.events.push({ messageId: data.messageId, classification: data.classification });
    current.push(data.messageId);
  });
  stub(prisma.skippedEmail, "createMany", async ({ data }: { data: Array<{ messageId: string }> }) => {
    db.skipped.push(...data.map((d) => d.messageId));
    current.push(...data.map((d) => d.messageId));
  });

  return { db, flush };
}

function googleError(status: number, reason: string) {
  return new Response(JSON.stringify({ error: { code: status, message: reason, errors: [{ reason }] } }), {
    status,
    headers: { "retry-after": "0" },
  });
}

/**
 * Fake Gmail: `ids` is the newest-first listing. Message IDs starting "job" are
 * application confirmations; everything else is a newsletter (unrelated).
 * After `rateLimitAfter` successful message fetches, every request is rate limited.
 */
function gmail(ids: string[], opts: { rateLimitAfter?: number; failAfter?: number; onGet?: () => void } = {}) {
  let gets = 0;
  return mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/messages")) {
      return Response.json({ messages: ids.map((id) => ({ id })) });
    }
    if (opts.rateLimitAfter !== undefined && gets >= opts.rateLimitAfter) {
      return googleError(429, "rateLimitExceeded");
    }
    if (opts.failAfter !== undefined && gets >= opts.failAfter) {
      return googleError(500, "backendError");
    }
    gets++;
    opts.onGet?.();
    const id = url.pathname.split("/").pop()!;
    const n = Number(id.replace(/\D/g, ""));
    const job = id.startsWith("job");
    return Response.json({
      id,
      threadId: id,
      internalDate: String(Date.now() - (1000 - n) * 60_000),
      snippet: job ? "We have received your application for the Software Engineer role." : "This week's deals",
      payload: {
        headers: job
          ? [
              { name: "Subject", value: `Thank you for applying to Acme${n}` },
              { name: "From", value: `Acme${n} Recruiting <no-reply@greenhouse.io>` },
            ]
          : [
              { name: "Subject", value: "Weekly newsletter" },
              { name: "From", value: "Shop <news@shop.example>" },
            ],
      },
    });
  });
}

const newestFirst = (n: number, prefix = "n") => Array.from({ length: n }, (_, i) => `${prefix}${n - i}`);

describe("syncUserInboxes", () => {
  beforeEach(() => {
    mock.method(pacing, "sleep", async () => {});
    mock.method(console, "warn", () => {});
    mock.method(console, "error", () => {});
  });
  afterEach(() => {
    mock.restoreAll();
    while (restores.length) restores.pop()!();
  });

  it("saves each batch as it arrives and records unrelated mail as skipped", async () => {
    const { db, flush } = fakeDb();
    // Snapshot what's saved each time a new message is fetched: by the time the
    // 6th message is fetched, the first batch of 5 must already be saved.
    const savedAtFetch: number[] = [];
    gmail([...newestFirst(8), "job9"].reverse(), {
      onGet: () => {
        flush();
        savedAtFetch.push(db.events.length + db.skipped.length);
      },
    });
    const outcome = await syncUserInboxes("u1");
    flush();

    assert.deepEqual(db.saves.map((s) => s.length), [5, 4]);
    assert.equal(savedAtFetch[5], 5);
    assert.equal(outcome.fetched, 9);
    assert.equal(outcome.moreRemaining, false);
    assert.equal(outcome.result.unrelatedSkipped, 8);
    assert.equal(db.skipped.length, 8);
    assert.deepEqual(db.events.map((e) => e.messageId), ["job9"]);
    assert.equal(db.lockedAt, null, "lock released");
  });

  it("doesn't fetch messages already saved or skipped", async () => {
    fakeDb({ skipped: ["n1", "n2", "n3"] });
    const fetchMock = gmail(newestFirst(5));
    const outcome = await syncUserInboxes("u1");
    // 1 list call + only n4 and n5
    assert.equal(fetchMock.mock.callCount(), 3);
    assert.equal(outcome.fetched, 2);
  });

  it("caps a run at 150 fetches, sets moreRemaining, and the next run continues", async () => {
    const { db } = fakeDb();
    gmail(newestFirst(200));
    const first = await syncUserInboxes("u1");
    assert.equal(first.fetched, 150);
    assert.equal(first.moreRemaining, true);
    assert.deepEqual(first.errors, []);
    assert.ok(db.skipped.includes("n1") && !db.skipped.includes("n151"), "oldest first");

    const second = await syncUserInboxes("u1");
    assert.equal(second.fetched, 50);
    assert.equal(second.moreRemaining, false);
    assert.equal(db.skipped.length, 200);
  });

  it("returns partial success with moreRemaining on a persistent rate limit", async () => {
    const { db } = fakeDb();
    gmail(newestFirst(40), { rateLimitAfter: 12 });
    const outcome = await syncUserInboxes("u1");
    // Batches 1 and 2 (10 messages) saved; batch 3 hit the limit partway and was dropped.
    assert.equal(outcome.fetched, 10);
    assert.equal(db.skipped.length, 10);
    assert.equal(outcome.moreRemaining, true);
    assert.deepEqual(outcome.errors, []);
    assert.deepEqual(outcome.syncedProviders, ["gmail"]);
    assert.equal(db.lockedAt, null, "lock released");
  });

  it("reports batches saved before a non-rate-limit failure", async () => {
    const { db } = fakeDb();
    gmail(newestFirst(40), { failAfter: 12 });
    const outcome = await syncUserInboxes("u1");
    assert.equal(outcome.fetched, 10);
    assert.equal(db.skipped.length, 10);
    assert.equal(outcome.errors.length, 1);
    assert.deepEqual(outcome.syncedProviders, []);
  });

  it("refuses to start while another sync holds the lock", async () => {
    const { db } = fakeDb({ lockedAt: new Date(Date.now() - 60_000) });
    const fetchMock = gmail(newestFirst(5));
    const outcome = await syncUserInboxes("u1");
    assert.equal(outcome.alreadyRunning, true);
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.ok(db.lockedAt, "other sync's lock left alone");
  });

  it("takes over a lock older than 5 minutes", async () => {
    fakeDb({ lockedAt: new Date(Date.now() - 6 * 60_000) });
    gmail(newestFirst(3));
    const outcome = await syncUserInboxes("u1");
    assert.equal(outcome.alreadyRunning, false);
    assert.equal(outcome.fetched, 3);
  });

  it("releases the lock when the sync fails", async () => {
    const { db } = fakeDb();
    mock.method(globalThis, "fetch", async () => googleError(401, "authError"));
    const outcome = await syncUserInboxes("u1");
    assert.equal(outcome.errors[0]?.reconnect, true);
    assert.equal(db.lockedAt, null);
  });
});
