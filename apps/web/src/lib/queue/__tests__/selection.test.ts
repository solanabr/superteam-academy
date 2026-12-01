import { describe, it, expect } from "vitest";
import {
  BACKOFF_BASE_MS,
  BACKOFF_MAX_MS,
  DRAIN_LIMIT,
  MAX_RETRIES,
  backoffMs,
  attemptFloorMs,
  compareLeastRecentlyAttempted,
  groupByUser,
  isDueForRetry,
  selectDueRows,
  type DrainableRow,
} from "../selection";

// ---------------------------------------------------------------------------
// The selection policy behind every drain of `pending_onchain_actions`.
//
// Written against the 21 Sep 2026 prod shape: 91 unresolved rows spread over 29
// days and 34 learners, 77 of them `quest_xp_mint` that no drain had ever
// selected because selection was `.eq("user_id", <whoever just logged in>)`
// with no ordering and no cap.
// ---------------------------------------------------------------------------

const NOW = Date.parse("2026-09-21T12:00:00.000Z");

function row(overrides: Partial<DrainableRow> & { id: string }): DrainableRow {
  return {
    user_id: "u1",
    action_type: "quest_xp_mint",
    reference_id: `ref-${overrides.id}`,
    payload: { xpAmount: 10 },
    retry_count: 0,
    attempt_count: 0,
    failed_at: "2026-09-01T00:00:00.000Z",
    last_attempt_at: null,
    last_error: null,
    resolved_at: null,
    ...overrides,
  };
}

const minutesAgo = (n: number) => new Date(NOW - n * 60_000).toISOString();

describe("attemptFloorMs", () => {
  it("charges nothing before the first attempt and grows after it", () => {
    expect(attemptFloorMs(0)).toBe(0);
    expect(attemptFloorMs(1)).toBe(BACKOFF_BASE_MS);
    expect(attemptFloorMs(3)).toBe(BACKOFF_BASE_MS * 4);
    expect(attemptFloorMs(null)).toBe(0);
    expect(attemptFloorMs(31)).toBe(BACKOFF_MAX_MS);
  });

  it("looks at a row once a day from its 32nd attempt", () => {
    expect(attemptFloorMs(32)).toBe(24 * 60 * 60_000);
    expect(attemptFloorMs(99)).toBe(24 * 60 * 60_000);
  });
});

describe("a row that stays gated past 32 attempts", () => {
  // The no-wallet shape: never failed, deferred 32 times, never resolved.
  const gated = (lastHoursAgo: number) => ({
    id: "no-wallet",
    user_id: "u1",
    action_type: "achievement",
    reference_id: "a1",
    payload: {},
    retry_count: 0,
    attempt_count: 32,
    failed_at: null,
    last_attempt_at: minutesAgo(lastHoursAgo * 60),
    last_error: "no-linked-wallet",
    resolved_at: null,
  });

  it("is picked at most once in 24 hours", () => {
    expect(isDueForRetry(gated(23), NOW)).toBe(false);
    expect(selectDueRows([gated(23)], { now: NOW })).toEqual([]);
    expect(isDueForRetry(gated(24), NOW)).toBe(true);
    expect(selectDueRows([gated(24)], { now: NOW })).toHaveLength(1);
  });
});

describe("backoffMs", () => {
  it("makes a never-failed row due immediately and grows 4x per failure", () => {
    expect(backoffMs(0)).toBe(0);
    expect(backoffMs(1)).toBe(BACKOFF_BASE_MS);
    expect(backoffMs(2)).toBe(BACKOFF_BASE_MS * 4);
    expect(backoffMs(3)).toBe(BACKOFF_BASE_MS * 16);
  });

  it("caps the step so a row near the budget is still looked at", () => {
    expect(backoffMs(MAX_RETRIES)).toBeLessThanOrEqual(BACKOFF_MAX_MS);
    expect(backoffMs(99)).toBe(BACKOFF_MAX_MS);
  });

  it("treats a null count as zero", () => {
    expect(backoffMs(null)).toBe(0);
  });
});

describe("isDueForRetry", () => {
  it("is always due when nothing has ever been attempted", () => {
    expect(
      isDueForRetry(
        { retry_count: 4, attempt_count: 9, last_attempt_at: null },
        NOW
      )
    ).toBe(true);
  });

  it("holds a just-attempted failing row back, and releases it after backoff", () => {
    const justTried = {
      retry_count: 1,
      attempt_count: 1,
      last_attempt_at: minutesAgo(1),
    };
    expect(isDueForRetry(justTried, NOW)).toBe(false);
    expect(
      isDueForRetry(
        { retry_count: 1, attempt_count: 1, last_attempt_at: minutesAgo(6) },
        NOW
      )
    ).toBe(true);
  });

  it("holds a DEFERRED row back even though it spent no retry budget", () => {
    // GATE finding 1: a deferral leaves retry_count at 0, so backoffMs alone
    // said "due now" forever and a gated row was permanently top of the queue.
    // attempt_count is what charges it a delay.
    const deferred = {
      retry_count: 0,
      attempt_count: 1,
      last_attempt_at: minutesAgo(1),
    };
    expect(isDueForRetry(deferred, NOW)).toBe(false);
    expect(
      isDueForRetry(
        { retry_count: 0, attempt_count: 1, last_attempt_at: minutesAgo(6) },
        NOW
      )
    ).toBe(true);
  });

  it("backs a repeatedly-deferred row off further each time", () => {
    // 40 deferrals is the capstone-gate shape: still owed, but asking again
    // every 15 minutes for a month is pure churn.
    const gated = {
      retry_count: 0,
      attempt_count: 40,
      last_attempt_at: minutesAgo(60),
    };
    expect(isDueForRetry(gated, NOW)).toBe(false);
    expect(attemptFloorMs(40)).toBe(24 * 60 * 60_000);
  });

  it("does not pin a row out of the queue on an unparseable stamp", () => {
    expect(
      isDueForRetry(
        { retry_count: 2, attempt_count: 2, last_attempt_at: "not a date" },
        NOW
      )
    ).toBe(true);
  });
});

describe("selectDueRows", () => {
  it("returns the oldest debt first, across users", () => {
    const selected = selectDueRows(
      [
        row({ id: "newest", user_id: "u3", failed_at: "2026-09-19T00:00:00Z" }),
        row({ id: "oldest", user_id: "u2", failed_at: "2026-08-22T00:00:00Z" }),
        row({ id: "middle", user_id: "u1", failed_at: "2026-09-02T00:00:00Z" }),
      ],
      { now: NOW }
    );
    expect(selected.map((r) => r.id)).toEqual(["oldest", "middle", "newest"]);
  });

  it("drops resolved rows and rows at the retry budget", () => {
    const selected = selectDueRows(
      [
        row({ id: "ok" }),
        row({ id: "done", resolved_at: "2026-09-20T00:00:00Z" }),
        row({ id: "spent", retry_count: MAX_RETRIES }),
        row({ id: "last-chance", retry_count: MAX_RETRIES - 1 }),
      ],
      { now: NOW }
    );
    expect(selected.map((r) => r.id).sort()).toEqual(["last-chance", "ok"]);
  });

  it("drops rows whose backoff has not elapsed", () => {
    const selected = selectDueRows(
      [
        row({
          id: "cooling",
          retry_count: 2,
          attempt_count: 2,
          last_attempt_at: minutesAgo(5),
        }),
        row({
          id: "ready",
          retry_count: 2,
          attempt_count: 2,
          last_attempt_at: minutesAgo(25),
        }),
      ],
      { now: NOW }
    );
    expect(selected.map((r) => r.id)).toEqual(["ready"]);
  });

  it("caps the run, keeping the oldest — a long backlog drains over ticks", () => {
    const candidates = Array.from({ length: DRAIN_LIMIT + 10 }, (_, i) =>
      row({
        id: `r${String(i).padStart(2, "0")}`,
        failed_at: new Date(
          Date.parse("2026-08-01T00:00:00Z") + i * 86_400_000
        ).toISOString(),
      })
    );
    const selected = selectDueRows(candidates, { now: NOW });
    expect(selected).toHaveLength(DRAIN_LIMIT);
    expect(selected[0]?.id).toBe("r00");
    expect(selected.at(-1)?.id).toBe(
      `r${String(DRAIN_LIMIT - 1).padStart(2, "0")}`
    );
  });

  it("orders a NULL failed_at first — it can only be the oldest row there is", () => {
    const selected = selectDueRows(
      [row({ id: "dated" }), row({ id: "undated", failed_at: null })],
      { now: NOW }
    );
    expect(selected.map((r) => r.id)).toEqual(["undated", "dated"]);
  });
});

describe("groupByUser", () => {
  it("groups by owner, placing each user by their oldest row", () => {
    const groups = groupByUser(
      selectDueRows(
        [
          row({ id: "b1", user_id: "ub", failed_at: "2026-09-05T00:00:00Z" }),
          row({ id: "a1", user_id: "ua", failed_at: "2026-08-22T00:00:00Z" }),
          row({ id: "a2", user_id: "ua", failed_at: "2026-09-10T00:00:00Z" }),
        ],
        { now: NOW }
      )
    );
    expect(groups.map((g) => g.userId)).toEqual(["ua", "ub"]);
    expect(groups[0]?.rows.map((r) => r.id)).toEqual(["a1", "a2"]);
  });

  it("skips an ownerless row rather than inventing a user", () => {
    expect(groupByUser([row({ id: "orphan", user_id: null })])).toEqual([]);
  });
});

describe("compareLeastRecentlyAttempted", () => {
  it("breaks a tie on id, so a run is deterministic", () => {
    const a = row({ id: "a", failed_at: "2026-09-01T00:00:00Z" });
    const b = row({ id: "b", failed_at: "2026-09-01T00:00:00Z" });
    expect(compareLeastRecentlyAttempted(a, b)).toBeLessThan(0);
    expect(compareLeastRecentlyAttempted(b, a)).toBeGreaterThan(0);
    expect(compareLeastRecentlyAttempted(a, a)).toBe(0);
  });
});
