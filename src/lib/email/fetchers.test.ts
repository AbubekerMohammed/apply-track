import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";

// fetchers imports oauth, which imports the Prisma client; it only needs a URL, not a live DB.
process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test";

type Fetchers = typeof import("./fetchers");
type OAuth = typeof import("./oauth");
let getJson: Fetchers["getJson"];
let fetchGmailMessages: Fetchers["fetchGmailMessages"];
let fetchOutlookMessages: Fetchers["fetchOutlookMessages"];
let MailAuthError: OAuth["MailAuthError"];
let MailConfigError: OAuth["MailConfigError"];

before(async () => {
  ({ getJson, fetchGmailMessages, fetchOutlookMessages } = await import("./fetchers"));
  ({ MailAuthError, MailConfigError } = await import("./oauth"));
});

const URL_ = "https://gmail.googleapis.com/gmail/v1/users/me/messages";

function googleError(status: number, reason: string, message = `boom: ${reason}`, headers = {}) {
  return new Response(
    JSON.stringify({ error: { code: status, message, errors: [{ reason, message }] } }),
    { status, headers: { "content-type": "application/json", ...headers } }
  );
}

function mockFetch(...responses: Response[]) {
  const queue = [...responses];
  return mock.method(globalThis, "fetch", async () => {
    const next = queue.shift();
    if (!next) throw new Error("unexpected extra fetch");
    return next;
  });
}

describe("getJson", () => {
  afterEach(() => mock.restoreAll());
  // Silence the server-side logging the function is expected to do.
  beforeEach(() => {
    mock.method(console, "error", () => {});
    mock.method(console, "warn", () => {});
  });

  it("returns JSON on success", async () => {
    mockFetch(Response.json({ messages: [] }));
    assert.deepEqual(await getJson(URL_, "t"), { messages: [] });
  });

  it("throws MailAuthError for 401 with Google's message", async () => {
    mockFetch(googleError(401, "authError", "Invalid Credentials"));
    await assert.rejects(getJson(URL_, "t"), (err: Error) => {
      assert.ok(err instanceof MailAuthError);
      assert.match(err.message, /401 authError: Invalid Credentials/);
      return true;
    });
  });

  it("throws MailAuthError for 403 insufficientPermissions", async () => {
    mockFetch(googleError(403, "insufficientPermissions"));
    await assert.rejects(getJson(URL_, "t"), MailAuthError);
  });

  it("throws MailConfigError for 403 accessNotConfigured", async () => {
    mockFetch(googleError(403, "accessNotConfigured", "Gmail API has not been used in project 123"));
    await assert.rejects(getJson(URL_, "t"), (err: Error) => {
      assert.ok(err instanceof MailConfigError);
      assert.match(err.message, /Gmail API is not enabled for this app/);
      assert.match(err.message, /403 accessNotConfigured: Gmail API has not been used/);
      return true;
    });
  });

  it("throws MailConfigError for SERVICE_DISABLED in error details", async () => {
    mockFetch(
      new Response(
        JSON.stringify({
          error: {
            code: 403,
            message: "Gmail API is disabled",
            status: "PERMISSION_DENIED",
            details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED" }],
          },
        }),
        { status: 403 }
      )
    );
    await assert.rejects(getJson(URL_, "t"), MailConfigError);
  });

  it("retries 403 rateLimitExceeded and 429, then succeeds", async () => {
    const fetchMock = mockFetch(
      googleError(403, "userRateLimitExceeded", "slow down", { "retry-after": "0" }),
      googleError(429, "rateLimitExceeded", "slow down", { "retry-after": "0" }),
      Response.json({ ok: true })
    );
    assert.deepEqual(await getJson(URL_, "t"), { ok: true });
    assert.equal(fetchMock.mock.callCount(), 3);
  });

  it("gives up after repeated rate limits with a non-auth error", async () => {
    const limited = () => googleError(429, "rateLimitExceeded", "slow down", { "retry-after": "0" });
    const fetchMock = mockFetch(limited(), limited(), limited(), limited());
    await assert.rejects(getJson(URL_, "t"), (err: Error) => {
      assert.ok(!(err instanceof MailAuthError));
      assert.match(err.message, /429 rateLimitExceeded: slow down/);
      return true;
    });
    assert.equal(fetchMock.mock.callCount(), 4);
  });

  it("does not treat an unrecognised 403 as an auth failure", async () => {
    mockFetch(googleError(403, "domainPolicy", "Blocked by admin"));
    await assert.rejects(getJson(URL_, "t"), (err: Error) => {
      assert.ok(!(err instanceof MailAuthError));
      assert.match(err.message, /403 domainPolicy: Blocked by admin/);
      return true;
    });
  });
});

describe("fetchGmailMessages", () => {
  beforeEach(() => {
    mock.method(console, "error", () => {});
    mock.method(console, "warn", () => {});
  });
  afterEach(() => mock.restoreAll());

  // Gmail lists newest first; ids here are numbered so higher = newer.
  // Serves `keyword` (newest first) in pages of up to `pageSize`, like messages.list.
  function gmailServer(opts: { keyword: string[]; rateLimitFrom?: number; pageSize?: number; queries?: string[] }) {
    let gets = 0;
    return mock.method(globalThis, "fetch", async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/messages")) {
        opts.queries?.push(url.searchParams.get("q") ?? "");
        const size = Math.min(opts.pageSize ?? 500, Number(url.searchParams.get("maxResults")));
        const start = Number(url.searchParams.get("pageToken") ?? 0);
        const page = opts.keyword.slice(start, start + size);
        const more = start + size < opts.keyword.length;
        return Response.json({
          messages: page.map((id) => ({ id })),
          ...(more && { nextPageToken: String(start + size) }),
        });
      }
      gets++;
      if (opts.rateLimitFrom !== undefined && gets > opts.rateLimitFrom) {
        return googleError(429, "rateLimitExceeded", "slow down", { "retry-after": "0" });
      }
      const id = url.pathname.split("/").pop()!;
      return Response.json({
        id,
        threadId: id,
        internalDate: String(Number(id.replace(/\D/g, "")) * 1000),
        snippet: "",
        payload: { headers: [{ name: "Subject", value: `subject ${id}` }] },
      });
    });
  }

  const newestFirst = (n: number, prefix = "m") =>
    Array.from({ length: n }, (_, i) => `${prefix}${n - i}`);

  function clock() {
    let t = 0;
    const sleeps: number[] = [];
    return {
      sleeps,
      deps: {
        now: () => t,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          t += ms;
        },
      },
    };
  }

  it("fetches oldest first in batches of 5, one batch per 500 ms", async () => {
    gmailServer({ keyword: newestFirst(25) });
    const { sleeps, deps } = clock();
    const batches: string[][] = [];
    const summary = await fetchGmailMessages(
      "t",
      90,
      new Set(),
      async (b) => void batches.push(b.map((m) => m.messageId)),
      deps
    );
    assert.deepEqual(batches.map((b) => b.length), [5, 5, 5, 5, 5]);
    assert.deepEqual(batches[0], ["m1", "m2", "m3", "m4", "m5"]);
    assert.deepEqual(sleeps, [500, 500, 500, 500]);
    assert.deepEqual(summary, { fetched: 25, moreRemaining: false, rateLimited: false });
  });

  it("caps a sync at 150 fetches and sets moreRemaining", async () => {
    const fetchMock = gmailServer({ keyword: newestFirst(200) });
    let handled = 0;
    const summary = await fetchGmailMessages("t", 90, new Set(["m1"]), async (b) => {
      handled += b.length;
    }, clock().deps);
    assert.equal(handled, 150);
    assert.deepEqual(summary, { fetched: 150, moreRemaining: true, rateLimited: false });
    // 1 list call + 150 message fetches
    assert.equal(fetchMock.mock.callCount(), 151);
  });

  it("stops with partial success on a persistent rate limit, keeping saved batches", async () => {
    const fetchMock = gmailServer({ keyword: newestFirst(40), rateLimitFrom: 20 });
    const saved: string[] = [];
    const summary = await fetchGmailMessages("t", 90, new Set(), async (b) => {
      saved.push(...b.map((m) => m.messageId));
    }, clock().deps);
    assert.equal(saved.length, 20);
    assert.deepEqual(summary, { fetched: 20, moreRemaining: true, rateLimited: true });
    // The failed batch's other requests were cancelled, not left retrying.
    const calls = fetchMock.mock.callCount();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchMock.mock.callCount(), calls);
  });

  it("leaves moreRemaining unset when exactly the cap's worth is pending", async () => {
    gmailServer({ keyword: newestFirst(150) });
    const summary = await fetchGmailMessages("t", 90, new Set(), async () => {}, clock().deps);
    assert.deepEqual(summary, { fetched: 150, moreRemaining: false, rateLimited: false });
  });

  it("returns partial success when listing itself is rate limited", async () => {
    mock.method(globalThis, "fetch", async () =>
      googleError(429, "rateLimitExceeded", "slow down", { "retry-after": "0" })
    );
    const summary = await fetchGmailMessages("t", 90, new Set(), async () => {}, clock().deps);
    assert.deepEqual(summary, { fetched: 0, moreRemaining: true, rateLimited: true });
  });

  it("lists one combined query so job-board and keyword mail share one date order", async () => {
    const queries: string[] = [];
    gmailServer({ keyword: newestFirst(3), queries });
    await fetchGmailMessages("t", 30, new Set(), async () => {}, clock().deps);
    assert.equal(queries.length, 1);
    assert.match(queries[0], /^newer_than:30d \(\(.*-category:promotions\) OR \(from:\(jobs-noreply@linkedin\.com/);
  });

  it("reaches the oldest unseen messages past the first 500 listed", async () => {
    // 700 matches; the newest 500 were saved by earlier runs.
    const all = newestFirst(700);
    const saved = new Set(all.slice(0, 500));
    gmailServer({ keyword: all });
    const batches: string[][] = [];
    const summary = await fetchGmailMessages(
      "t",
      30,
      saved,
      async (b) => void batches.push(b.map((m) => m.messageId)),
      clock().deps
    );
    assert.deepEqual(batches[0], ["m1", "m2", "m3", "m4", "m5"]);
    assert.deepEqual(summary, { fetched: 150, moreRemaining: true, rateLimited: false });

    // Once only the newest are left, the run reports done.
    gmailServer({ keyword: all });
    const done = await fetchGmailMessages(
      "t",
      30,
      new Set(all.slice(0, 650)),
      async () => {},
      clock().deps
    );
    assert.deepEqual(done, { fetched: 50, moreRemaining: false, rateLimited: false });
  });

  it("still throws auth errors", async () => {
    mock.method(globalThis, "fetch", async () => googleError(401, "authError", "Invalid Credentials"));
    await assert.rejects(
      fetchGmailMessages("t", 90, new Set(), async () => {}, clock().deps),
      MailAuthError
    );
  });
});

describe("fetchOutlookMessages", () => {
  afterEach(() => mock.restoreAll());

  it("saves the whole window oldest first, not page by page newest first", async () => {
    // Graph returns newest first: page 1 has the interview, page 2 the confirmation.
    const msg = (id: string, day: number) => ({
      id,
      conversationId: id,
      receivedDateTime: new Date(Date.UTC(2026, 10, day)).toISOString(),
      from: { emailAddress: { name: "Acme", address: "jobs@acme.example" } },
      subject: id,
      bodyPreview: "",
    });
    const pages = [
      { value: [msg("interview", 20), msg("other", 15)], "@odata.nextLink": "https://graph.microsoft.com/next" },
      { value: [msg("confirmation", 10)] },
    ];
    mock.method(globalThis, "fetch", async () => Response.json(pages.shift()));
    const order: string[] = [];
    const summary = await fetchOutlookMessages("t", 30, new Set(), async (b) => {
      order.push(...b.map((m) => m.messageId));
    });
    assert.deepEqual(order, ["confirmation", "other", "interview"]);
    assert.deepEqual(summary, { fetched: 3, moreRemaining: false, rateLimited: false });
  });

  it("saves nothing when rate limited partway through the window", async () => {
    mock.method(console, "warn", () => {});
    mock.method(console, "error", () => {});
    let calls = 0;
    mock.method(globalThis, "fetch", async () =>
      calls++ === 0
        ? Response.json({ value: [], "@odata.nextLink": "https://graph.microsoft.com/next" })
        : new Response(JSON.stringify({ error: { code: "TooManyRequests", message: "slow" } }), {
            status: 429,
            headers: { "retry-after": "0" },
          })
    );
    let handled = 0;
    const summary = await fetchOutlookMessages("t", 30, new Set(), async () => {
      handled++;
    });
    assert.equal(handled, 0);
    assert.deepEqual(summary, { fetched: 0, moreRemaining: true, rateLimited: true });
  });
});
