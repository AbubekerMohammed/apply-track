import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { UserSyncOutcome } from "./sync-user";
import { retryAfterSeconds, syncResponse } from "./sync-response";

function outcome(overrides: Partial<UserSyncOutcome> = {}): UserSyncOutcome {
  return {
    result: {
      totalProcessed: 0,
      newApplicationsCreated: 0,
      stagesUpdated: 0,
      needsReviewCount: 0,
      duplicatesSkipped: 0,
      unrelatedSkipped: 0,
    },
    errors: [],
    syncedProviders: ["gmail"],
    fetched: 150,
    moreRemaining: false,
    rateLimited: false,
    alreadyRunning: false,
    ...overrides,
  };
}

describe("retryAfterSeconds", () => {
  it("is 5 when the run stopped at the per-sync cap", () => {
    assert.equal(retryAfterSeconds({ moreRemaining: true, rateLimited: false }), 5);
  });
  it("is 60 when a rate limit stopped the run", () => {
    assert.equal(retryAfterSeconds({ moreRemaining: true, rateLimited: true }), 60);
  });
  it("is absent once the inbox is fully synced", () => {
    assert.equal(retryAfterSeconds({ moreRemaining: false, rateLimited: false }), undefined);
  });
});

describe("syncResponse", () => {
  it("returns retryAfterSeconds 5 with moreRemaining after a capped run", async () => {
    const res = syncResponse(outcome({ moreRemaining: true }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.moreRemaining, true);
    assert.equal(body.retryAfterSeconds, 5);
  });

  it("returns retryAfterSeconds 60 after a rate-limited run", async () => {
    const res = syncResponse(outcome({ moreRemaining: true, rateLimited: true, fetched: 10 }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).retryAfterSeconds, 60);
  });

  it("omits retryAfterSeconds when nothing remains", async () => {
    const body = await syncResponse(outcome()).json();
    assert.equal(body.moreRemaining, false);
    assert.equal("retryAfterSeconds" in body, false);
  });

  it("returns 409 with retryAfterSeconds 15 while another sync runs", async () => {
    const res = syncResponse(outcome({ alreadyRunning: true, syncedProviders: [] }));
    assert.equal(res.status, 409);
    assert.equal(res.headers.get("retry-after"), "15");
    const body = await res.json();
    assert.equal(body.retryAfterSeconds, 15);
    assert.equal(body.alreadyRunning, true);
  });

  it("returns 502 without retryAfterSeconds when every inbox failed", async () => {
    const res = syncResponse(
      outcome({
        syncedProviders: [],
        fetched: 0,
        errors: [{ provider: "gmail", message: "Gmail access expired. Please reconnect.", reconnect: true }],
      })
    );
    assert.equal(res.status, 502);
    assert.equal("retryAfterSeconds" in (await res.json()), false);
  });

  it("returns saved progress with the error when a sync failed partway", async () => {
    const res = syncResponse(
      outcome({
        syncedProviders: [],
        fetched: 10,
        errors: [{ provider: "gmail", message: "Could not sync Gmail right now. Try again shortly.", reconnect: false }],
      })
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.fetched, 10);
    assert.equal(body.errors.length, 1);
  });

  it("returns 400 when no inbox is connected", async () => {
    const res = syncResponse(outcome({ syncedProviders: [], fetched: 0 }));
    assert.equal(res.status, 400);
  });
});
