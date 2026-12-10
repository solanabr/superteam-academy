/* eslint-disable import/order -- vi.mock calls must be hoisted above the
   module-under-test import, which forces that import to sit after non-import
   code (same pattern as the other solana/__tests__ suites). */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Regression suite for #372 — credit-loss in the on-chain retry queue.
//
// Before the fix, the `course_finalize` and `xp` retry handlers checked only
// the RPC *error* and then unconditionally stamped resolved_at. When award_xp
// credited 0 because the 5000/day cap was already eaten, the owed XP was marked
// delivered and lost forever. These tests drive retryPendingOnchainActions with
// a stubbed admin client whose award_xp return value we control, and assert on
// exactly which columns the queue row is patched with.
// ---------------------------------------------------------------------------

interface UpdateCapture {
  id: unknown;
  patch: Record<string, unknown>;
}

interface PendingRow {
  id: string;
  action_type: string;
  reference_id: string;
  retry_count: number | null;
  payload: Record<string, unknown>;
  /** Selection fields — defaulted by `row()` below so each test states only
   *  what it cares about. */
  user_id?: string | null;
  failed_at?: string | null;
  last_attempt_at?: string | null;
  attempt_count?: number | null;
  resolved_at?: string | null;
}

// Hoisted shared state so the module mocks (evaluated before the test body) can
// read/mutate it. Each test rewrites `rows` / configures `awardXp` in beforeEach.
const h = vi.hoisted(() => ({
  rows: [] as PendingRow[],
  walletAddress: "WALLET_ADDR" as string | null,
  updates: [] as UpdateCapture[],
  awardXp: vi.fn<
    (params: Record<string, unknown>) => {
      data: number | null;
      error: { message: string } | null;
    }
  >(),
  fetchEnrollment: vi.fn(),
  finalizeCourse: vi.fn(),
  awardAchievement: vi.fn(),
  /** Whether the AchievementReceipt PDA already exists on-chain. */
  fetchAchievementReceipt: vi.fn<() => Promise<boolean>>(),
  isCourseInMaintenance: vi.fn<(courseId: string) => Promise<boolean>>(),
  isPlatformFrozen: vi.fn<() => Promise<boolean>>(),
  getCourseById: vi.fn(),
  checkCapstoneCredentialGate:
    vi.fn<
      (
        client: unknown,
        userId: string,
        courseId: string
      ) => Promise<{ status: string }>
    >(),
  // F5 — simulate the maintenance-defer marker WRITE itself failing (a
  // transient DB error), independent of any other update in the sweep.
  deferWriteShouldError: false,
  // ── quest_xp_mint support ──
  /** Builds+signs the mint tx; the signature is known before anything is sent. */
  buildSignedRewardXpTx: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  /** Broadcasts the already-signed bytes. */
  sendSignedTransaction: vi.fn<(...args: unknown[]) => Promise<void>>(),
  /** Rows the conditional claim update returns; [] = another drain won it. */
  claimResult: [{ id: "xptx-1" }] as { id: string }[],
  /** PostgREST error returned by the enqueue upsert (supabase-js does not throw). */
  enqueueError: null as { message: string } | null,
  /** Mirrors the real error class: broadcast rejected, nothing reached the cluster. */
  TransactionNotBroadcastError: class extends Error {
    constructor(
      readonly signature: string,
      readonly cause: unknown
    ) {
      super(`reward_xp transaction ${signature} was never broadcast`);
      this.name = "TransactionNotBroadcastError";
    }
  },
  /** Rows inserted into pending_onchain_actions during the sweep. */
  inserts: [] as Record<string, unknown>[],
  /** Next id handed to an inserted queue row. */
  insertedRowId: "r-mint-new",
  /** Simulate the unique constraint already holding a row (re-sweep). */
  insertConflicts: false,
  /** The xp_transactions row the mint case looks up, keyed by idempotency key. */
  xpLedgerRow: null as { id: string; tx_signature: string | null } | null,
  /** Updates applied to xp_transactions (the signature backfill). */
  ledgerUpdates: [] as { id: unknown; patch: Record<string, unknown> }[],
  /** Simulate the signature-backfill write failing. */
  stampShouldError: false,
  /** Queue rows a concurrent drain holds — claim_onchain_action returns []. */
  claimedElsewhere: new Set<string>(),
  /** Every claim_onchain_action call, in order. */
  claims: [] as string[],
}));

vi.mock("server-only", () => ({}));
vi.mock(
  "@/lib/platform-spend/budget",
  () => import("@/lib/platform-spend/__tests__/budget-pass-through")
);

vi.mock("@solana/web3.js", () => ({
  PublicKey: class {
    constructor(public value: string) {}
    toBase58() {
      return this.value;
    }
  },
}));

vi.mock("../pda", () => ({
  getProgramId: () => ({ toBase58: () => "PROGRAM_ID" }),
}));

vi.mock("../academy-program", () => ({
  getConnection: () => ({}),
  hasBackendSigner: () => true,
  awardAchievement: (...args: unknown[]) => h.awardAchievement(...args),
  finalizeCourse: (...args: unknown[]) => h.finalizeCourse(...args),
  issueCredential: vi.fn(),
  buildSignedRewardXpTx: (...args: unknown[]) =>
    h.buildSignedRewardXpTx(...args),
  sendSignedTransaction: (...args: unknown[]) =>
    h.sendSignedTransaction(...args),
  // Real class, so the drainer's `instanceof` branch is genuinely exercised —
  // a plain stub would make the pre-broadcast path untestable.
  TransactionNotBroadcastError: h.TransactionNotBroadcastError,
}));

vi.mock("../academy-reads", () => ({
  fetchAchievementReceipt: () => h.fetchAchievementReceipt(),
  fetchEnrollment: (...args: unknown[]) => h.fetchEnrollment(...args),
  fetchCourse: vi.fn(),
}));

vi.mock("@/lib/content/queries", () => ({
  getCourseById: (...args: unknown[]) => h.getCourseById(...args),
}));

vi.mock("@/lib/content/deployments", () => ({
  isCourseInMaintenance: (...args: [string]) =>
    h.isCourseInMaintenance(...args),
}));

vi.mock("@/lib/platform/freeze", () => ({
  isPlatformFrozen: () => h.isPlatformFrozen(),
}));

vi.mock("@/lib/credentials/capstone-gate", () => ({
  checkCapstoneCredentialGate: (...args: [unknown, string, string]) =>
    h.checkCapstoneCredentialGate(...args),
}));

vi.mock("@/lib/supabase/admin", () => {
  // Minimal chainable stub of the Supabase query builder. The drain's row read
  // is `select().is().lt().or().order().limit()`, so `.limit()` is the terminal
  // that yields `h.rows`; `.single()` / `.maybeSingle()` are the other terminal
  // reads, and an `.update(...).eq("id", …)` chain records the patch when
  // awaited (via the thenable `then`).
  class Chain {
    private isUpdate = false;
    private patch: Record<string, unknown> | null = null;
    private updateId: unknown = undefined;

    constructor(private table: string) {}

    select(): this {
      return this;
    }
    is(): this {
      return this;
    }
    update(patch: Record<string, unknown>): this {
      this.isUpdate = true;
      this.patch = patch;
      return this;
    }
    upsert(row: Record<string, unknown>): this {
      h.inserts.push(row);
      return this;
    }
    eq(column: string, value: unknown): this {
      if (this.isUpdate && column === "id") this.updateId = value;
      return this;
    }
    lt(): this {
      return this;
    }
    or(): this {
      return this;
    }
    order(): this {
      return this;
    }
    limit(): Promise<{ data: PendingRow[]; error: null }> {
      return Promise.resolve({ data: h.rows, error: null });
    }
    // The mint case's ledger lookup, and the enqueue's `.select().maybeSingle()`.
    maybeSingle(): Promise<{
      data: unknown;
      error: { message: string } | null;
    }> {
      if (this.table === "xp_transactions") {
        return Promise.resolve({ data: h.xpLedgerRow, error: null });
      }
      // pending_onchain_actions upsert → the row it created, or null when the
      // UNIQUE(user_id, action_type, reference_id) key already held one.
      // supabase-js reports a rejected write (CHECK violation, transient) in
      // `error` — it does NOT throw — so the stub must be able to do the same.
      if (h.enqueueError) {
        return Promise.resolve({ data: null, error: h.enqueueError });
      }
      const inserted = h.inserts[h.inserts.length - 1];
      if (h.insertConflicts || !inserted) {
        return Promise.resolve({ data: null, error: null });
      }
      return Promise.resolve({
        data: {
          ...inserted,
          id: h.insertedRowId,
          retry_count: 0,
          resolved_at: null,
        },
        error: null,
      });
    }
    single(): Promise<{
      data: { wallet_address: string } | null;
      error: null;
    }> {
      return Promise.resolve({
        data: h.walletAddress ? { wallet_address: h.walletAddress } : null,
        error: null,
      });
    }
    then(
      onFulfilled?: (value: {
        data: { id: string }[] | null;
        error: { message: string } | null;
      }) => unknown
    ): Promise<unknown> {
      // The signature CLAIM: `update(...).eq("id").is("tx_signature", null)
      // .select("id")`. Returning [] models losing the race to another drain.
      // The claim RELEASE (`tx_signature: null`) also lands here.
      if (this.isUpdate && this.patch && this.table === "xp_transactions") {
        h.ledgerUpdates.push({ id: this.updateId, patch: this.patch });
        if (h.stampShouldError) {
          return Promise.resolve({
            data: null,
            error: { message: "claim failed" },
          }).then(onFulfilled);
        }
        return Promise.resolve({ data: h.claimResult, error: null }).then(
          onFulfilled
        );
      }
      if (this.isUpdate && this.patch) {
        h.updates.push({ id: this.updateId, patch: this.patch });
        // F5 — the maintenance-defer marker is the ONLY update that sets
        // `last_error` to a "course-in-maintenance:" value without also
        // touching `retry_count`. Simulating a DB error on exactly that
        // write (and no other) lets the test isolate the defer-write's own
        // failure from every other update in the sweep.
        const isDeferMarker =
          typeof this.patch.last_error === "string" &&
          this.patch.last_error.startsWith("course-in-maintenance:") &&
          this.patch.retry_count === undefined;
        if (isDeferMarker && h.deferWriteShouldError) {
          return Promise.resolve({
            data: null,
            error: { message: "supabase down" },
          }).then(onFulfilled);
        }
      }
      return Promise.resolve({ data: null, error: null }).then(onFulfilled);
    }
  }

  return {
    createAdminClient: () => ({
      from: (table: string) => new Chain(table),
      // award_xp is driven per-test; `claim_onchain_action` is the #1247 attempt
      // claim, which must hand the row back or the drain skips it (a test can
      // put an id in `h.claimedElsewhere` to model losing the race); every
      // other SECURITY DEFINER call (unlock_achievement) succeeds quietly, as
      // it does in practice.
      rpc: (fn: string, params: Record<string, unknown>) => {
        if (fn === "award_xp") return Promise.resolve(h.awardXp(params));
        if (fn === "claim_onchain_action") {
          const id = params.p_id as string;
          h.claims.push(id);
          if (h.claimedElsewhere.has(id)) {
            return Promise.resolve({ data: [], error: null });
          }
          return Promise.resolve({
            data: [{ id, attempt_count: 1 }],
            error: null,
          });
        }
        return Promise.resolve({ data: null, error: null });
      },
    }),
  };
});

import { retryPendingOnchainActions } from "../onchain-queue";
import {
  XpAccountClosedError,
  XpAccountFundingInFlightError,
} from "../xp-account-errors";
import { MAX_RETRIES } from "@/lib/gamification/xp-queue-settlement";
import { PlatformSpendRefusedError } from "@/lib/platform-spend/spend-cost";
import { releasePlatformSpend } from "@/lib/platform-spend/budget";

const USER_ID = "user-1";

/**
 * The row's FINAL state: every patch the queue wrote to `rowId`, merged in
 * order, or undefined if it was never touched.
 *
 * Since #1247 a row takes two writes per attempt — `markAttempt` stamps
 * `retry_count` + `last_attempt_at` BEFORE the work, then the outcome write
 * resolves it, records an error, or (a deferral) restores `retry_count`. The
 * merge is the state the next drain will read, so that is what these tests
 * assert on.
 */
function patchFor(rowId: string): Record<string, unknown> | undefined {
  const patches = h.updates.filter((u) => u.id === rowId);
  if (patches.length === 0) return undefined;
  return Object.assign({}, ...patches.map((u) => u.patch));
}

/** All patches written to `rowId`, unmerged — for tests that count writes. */
function patchesFor(rowId: string): Record<string, unknown>[] {
  return h.updates.filter((u) => u.id === rowId).map((u) => u.patch);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

// The drain runs only on production (onchain-queue-gate.test.ts).
beforeEach(() => {
  vi.stubEnv("VERCEL_ENV", "production");
  h.rows = [];
  h.walletAddress = "WALLET_ADDR";
  h.updates.length = 0;
  h.awardXp.mockReset();
  h.fetchEnrollment.mockReset();
  h.finalizeCourse.mockReset();
  h.awardAchievement.mockReset();
  h.awardAchievement.mockResolvedValue({
    signature: "AWARD_SIG",
    assetAddress: { toBase58: () => "ASSET_ADDR" },
  });
  h.fetchAchievementReceipt.mockReset();
  h.fetchAchievementReceipt.mockResolvedValue(false);
  h.isCourseInMaintenance.mockReset();
  h.isPlatformFrozen.mockReset();
  h.isPlatformFrozen.mockResolvedValue(false);
  h.getCourseById.mockReset();
  h.checkCapstoneCredentialGate.mockReset();
  // Default: non-capstone course — the gate is a no-op so the existing
  // certificate/finalize tests exercise their original paths unchanged.
  h.checkCapstoneCredentialGate.mockResolvedValue({ status: "not_capstone" });
  h.deferWriteShouldError = false;
  h.buildSignedRewardXpTx.mockReset();
  h.buildSignedRewardXpTx.mockResolvedValue({
    signature: "MINT_SIG",
    rawTransaction: Buffer.from("signed-bytes"),
    blockhash: "BLOCKHASH",
    lastValidBlockHeight: 1000,
  });
  h.sendSignedTransaction.mockReset();
  h.sendSignedTransaction.mockResolvedValue(undefined);
  h.claimResult = [{ id: "xptx-1" }];
  h.enqueueError = null;
  h.inserts.length = 0;
  h.insertedRowId = "r-mint-new";
  h.insertConflicts = false;
  h.xpLedgerRow = { id: "xptx-1", tx_signature: null };
  h.ledgerUpdates.length = 0;
  h.stampShouldError = false;
  h.claimedElsewhere.clear();
  h.claims.length = 0;
  // Default: course already finalized on-chain, so finalizeCourse is skipped
  // and each test exercises the XP-settlement path in isolation.
  h.fetchEnrollment.mockResolvedValue({ completed_at: 1_700_000_000 });
  // Default: no course is under maintenance — existing tests exercise the
  // ordinary on-chain path unless a test explicitly gates a course.
  h.isCourseInMaintenance.mockResolvedValue(false);
});

describe("retryPendingOnchainActions — xp credit-loss (#372)", () => {
  it("leaves an xp row UNRESOLVED with retry_count untouched when the cap ate the credit", async () => {
    h.rows = [
      {
        id: "r-xp",
        action_type: "xp",
        reference_id: "lesson-1",
        retry_count: 0,
        payload: { lessonId: "lesson-1", xpAmount: 50 },
      },
    ];
    h.awardXp.mockReturnValue({ data: 0, error: null }); // cap consumed it

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-xp");
    expect(patch).toBeDefined();
    // The bug: this used to be a resolved_at stamp.
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBeUndefined();
    expect(patch?.last_error).toBe("daily-cap-deferred");
  });

  it("resolves an xp row once award_xp reports a positive credit", async () => {
    h.rows = [
      {
        id: "r-xp-ok",
        action_type: "xp",
        reference_id: "lesson-2",
        retry_count: 0,
        payload: { lessonId: "lesson-2", xpAmount: 50 },
      },
    ];
    h.awardXp.mockReturnValue({ data: 50, error: null });

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-xp-ok");
    expect(typeof patch?.resolved_at).toBe("string");
    expect(patch?.retry_count).toBeUndefined();
  });

  it("bumps retry_count on a transient award_xp RPC error", async () => {
    h.rows = [
      {
        id: "r-xp-err",
        action_type: "xp",
        reference_id: "lesson-3",
        retry_count: 2,
        payload: { lessonId: "lesson-3", xpAmount: 50 },
      },
    ];
    h.awardXp.mockReturnValue({ data: null, error: { message: "rpc down" } });

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-xp-err");
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBe(3);
    expect(patch?.last_error).toBe("rpc down");
  });

  it("passes reference_id as the award_xp idempotency key (safe re-sweep)", async () => {
    h.rows = [
      {
        id: "r-xp-idem",
        action_type: "xp",
        reference_id: "lesson-4",
        retry_count: 0,
        payload: { lessonId: "lesson-4", xpAmount: 40 },
      },
    ];
    h.awardXp.mockReturnValue({ data: 40, error: null });

    await retryPendingOnchainActions(USER_ID);

    expect(h.awardXp).toHaveBeenCalledWith(
      expect.objectContaining({
        p_idempotency_key: "lesson-4",
        p_amount: 40,
        p_source: "lesson", // #736 — the "xp" thread credits lesson XP
      })
    );
  });
});

describe("retryPendingOnchainActions — course_finalize credit-loss (#372)", () => {
  it("leaves a course_finalize row UNRESOLVED when a genuinely-owed bonus is cap-eaten", async () => {
    h.rows = [
      {
        id: "r-cf",
        action_type: "course_finalize",
        reference_id: "course-1",
        retry_count: 0,
        payload: { courseId: "course-1", walletAddress: "W", xpAmount: 2000 },
      },
    ];
    h.awardXp.mockReturnValue({ data: 0, error: null }); // cap consumed it

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-cf");
    expect(patch).toBeDefined();
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBeUndefined();
    expect(patch?.last_error).toBe("daily-cap-deferred");
  });

  it("bumps retry_count on a course_finalize row whose xpAmount is present but not a number (malformed, not silent-resolve)", async () => {
    h.rows = [
      {
        id: "r-cf-bad",
        action_type: "course_finalize",
        reference_id: "course-bad",
        retry_count: 1,
        payload: {
          courseId: "course-bad",
          walletAddress: "W",
          xpAmount: "2000",
        },
      },
    ];

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-cf-bad");
    expect(patch).toBeDefined();
    // A malformed amount must NOT silently resolve — it retries, symmetric with
    // the "xp" case (which throws on an invalid xpAmount).
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBe(2);
    expect(String(patch?.last_error)).toContain(
      "Invalid course_finalize payload"
    );
    expect(h.awardXp).not.toHaveBeenCalled();
  });

  it("resolves a course_finalize row that owes no XP (real producer payload) without calling award_xp", async () => {
    h.rows = [
      {
        id: "r-cf-noxp",
        action_type: "course_finalize",
        reference_id: "course-2",
        retry_count: 0,
        payload: { courseId: "course-2", walletAddress: "W" }, // no xpAmount
      },
    ];

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-cf-noxp");
    expect(typeof patch?.resolved_at).toBe("string");
    expect(h.awardXp).not.toHaveBeenCalled();
  });

  it("resolves a course_finalize row when the owed bonus is actually credited", async () => {
    h.rows = [
      {
        id: "r-cf-ok",
        action_type: "course_finalize",
        reference_id: "course-3",
        retry_count: 0,
        payload: { courseId: "course-3", walletAddress: "W", xpAmount: 1500 },
      },
    ];
    h.awardXp.mockReturnValue({ data: 1500, error: null });

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-cf-ok");
    expect(typeof patch?.resolved_at).toBe("string");
    expect(h.awardXp).toHaveBeenCalledWith(
      expect.objectContaining({
        p_idempotency_key: "course-3",
        p_amount: 1500,
        p_source: "course_completion", // #736
      })
    );
  });
});

// ---------------------------------------------------------------------------
// Regression suite for the adversarial-review Fix 1 — the maintenance gate was
// not wired into this login-triggered drain. During a close+recreate's
// absent-PDA window (lib/admin/recreate-course.ts), a login could drain a
// gated course's queued finalize/certificate, hit the on-chain revert, and
// bump retry_count. Repeated drains across an extended outage could push
// retry_count to 5, at which point the `.lt("retry_count", 5)` fetch filter
// EXCLUDES the row forever — abandoning it even after the operator redeploys.
// The fix: check the gate FIRST and DEFER (skip, leave the row, do not touch
// retry_count) exactly like the daily-cap deferral already does for XP.
// ---------------------------------------------------------------------------
describe("retryPendingOnchainActions — maintenance-gate deferral (adversarial-review fix 1)", () => {
  it("defers a course_finalize row for a course under maintenance, WITHOUT bumping retry_count or resolving it", async () => {
    h.rows = [
      {
        id: "r-cf-gated",
        action_type: "course_finalize",
        reference_id: "course-gated",
        retry_count: 1,
        payload: { courseId: "course-gated", walletAddress: "W" },
      },
    ];
    h.isCourseInMaintenance.mockImplementation(
      async (courseId: string) => courseId === "course-gated"
    );

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-cf-gated");
    expect(patch).toBeDefined();
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBeUndefined();
    expect(String(patch?.last_error)).toContain("course-in-maintenance");
    // The on-chain finalize must never even be attempted while gated.
    expect(h.finalizeCourse).not.toHaveBeenCalled();
    expect(h.fetchEnrollment).not.toHaveBeenCalled();
  });

  it("proceeds as before with a course_finalize row for an UNGATED course", async () => {
    h.rows = [
      {
        id: "r-cf-ungated",
        action_type: "course_finalize",
        reference_id: "course-ungated",
        retry_count: 0,
        payload: { courseId: "course-ungated", walletAddress: "W" },
      },
    ];
    h.isCourseInMaintenance.mockResolvedValue(false);
    // Already finalized on-chain (beforeEach default) — no xpAmount owed, so
    // this resolves purely on the finalize check.

    await retryPendingOnchainActions(USER_ID);

    expect(h.isCourseInMaintenance).toHaveBeenCalledWith("course-ungated");
    const patch = patchFor("r-cf-ungated");
    expect(typeof patch?.resolved_at).toBe("string");
  });

  it("defers a certificate row for a course under maintenance, WITHOUT bumping retry_count", async () => {
    h.rows = [
      {
        id: "r-cert-gated",
        action_type: "certificate",
        reference_id: "course-gated",
        retry_count: 2,
        payload: { courseId: "course-gated" },
      },
    ];
    h.isCourseInMaintenance.mockImplementation(
      async (courseId: string) => courseId === "course-gated"
    );

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-cert-gated");
    expect(patch).toBeDefined();
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBeUndefined();
    expect(String(patch?.last_error)).toContain("course-in-maintenance");
    // Deferred before any of the certificate-mint machinery runs.
    expect(h.getCourseById).not.toHaveBeenCalled();
    expect(h.fetchEnrollment).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // F5 — a transient DB error writing the defer marker must not fall through
  // to the outer catch's bumpRetry path. Before the fix, this write was
  // unwrapped: a throw here escaped past the `continue` and into the switch's
  // shared catch, which bumps retry_count exactly like an ordinary on-chain
  // failure — reintroducing the abandonment vector (a login during a
  // recreate, hitting a flaky DB write, burning a retry attempt instead of
  // deferring).
  // -------------------------------------------------------------------------
  it("F5: a defer-write failure skips the on-chain action WITHOUT bumping retry_count", async () => {
    h.rows = [
      {
        id: "r-cf-gated-dbfail",
        action_type: "course_finalize",
        reference_id: "course-gated",
        retry_count: 1,
        payload: { courseId: "course-gated", walletAddress: "W" },
      },
    ];
    h.isCourseInMaintenance.mockImplementation(
      async (courseId: string) => courseId === "course-gated"
    );
    h.deferWriteShouldError = true;

    await retryPendingOnchainActions(USER_ID);

    // Exactly ONE update was attempted for this row — the defer marker write
    // itself (which failed). No SECOND update (a bumpRetry-style patch with
    // retry_count) was made for it.
    // The row was claimed (#1247 — the attempt stamp is an RPC, so it is not a
    // table write), then the defer marker was attempted and failed. That is the
    // ONLY write: crucially NOT a second, bumpRetry-style write carrying
    // retry_count.
    expect(h.claims).toContain("r-cf-gated-dbfail");
    const rowUpdates = patchesFor("r-cf-gated-dbfail");
    expect(rowUpdates).toHaveLength(1);
    const patch = patchFor("r-cf-gated-dbfail");
    expect(patch?.retry_count).toBeUndefined();
    expect(patch?.resolved_at).toBeUndefined();
    // The on-chain finalize must still never be attempted while gated, even
    // though the defer marker write failed.
    expect(h.finalizeCourse).not.toHaveBeenCalled();
    expect(h.fetchEnrollment).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Reset wave B2 — GLOBAL deploy-window freeze. While the platform is frozen,
// the drainer must DEFER every on-chain-write case in Pass 2 (achievement,
// certificate, course_finalize, xp, enroll) WITHOUT bumping retry_count — the
// same durable-defer contract as the per-course maintenance gate, but
// platform-wide. quest_xp (Pass 1, DB-only, wallet-less) is NOT an on-chain
// write and keeps flowing even while frozen.
// ---------------------------------------------------------------------------
describe("retryPendingOnchainActions — global freeze deferral (reset wave B2)", () => {
  it("defers EVERY Pass-2 case with a platform-frozen marker, no retry bump, no on-chain call", async () => {
    h.rows = [
      {
        id: "r-ach",
        action_type: "achievement",
        reference_id: "achievement-first",
        retry_count: 1,
        payload: { achievementId: "achievement-first", walletAddress: "W" },
      },
      {
        id: "r-cert",
        action_type: "certificate",
        reference_id: "course-1",
        retry_count: 0,
        payload: { courseId: "course-1" },
      },
      {
        id: "r-cf",
        action_type: "course_finalize",
        reference_id: "course-1",
        retry_count: 3,
        payload: { courseId: "course-1", walletAddress: "W" },
      },
      {
        id: "r-xp",
        action_type: "xp",
        reference_id: "lesson-9",
        retry_count: 0,
        payload: { lessonId: "lesson-9", xpAmount: 50 },
      },
      {
        id: "r-enroll",
        action_type: "enroll",
        reference_id: "course-1",
        retry_count: 0,
        payload: { courseId: "course-1", walletAddress: "W", txSignature: "S" },
      },
    ];
    h.isPlatformFrozen.mockResolvedValue(true);

    await retryPendingOnchainActions(USER_ID);

    for (const id of ["r-ach", "r-cert", "r-cf", "r-xp", "r-enroll"]) {
      const patch = patchFor(id);
      expect(patch, `row ${id} should be deferred`).toBeDefined();
      expect(patch?.last_error).toBe("platform-frozen");
      expect(patch?.retry_count).toBeUndefined();
      expect(patch?.resolved_at).toBeUndefined();
    }
    // No on-chain write and no chain read may be attempted while frozen.
    expect(h.awardAchievement).not.toHaveBeenCalled();
    expect(h.finalizeCourse).not.toHaveBeenCalled();
    expect(h.fetchEnrollment).not.toHaveBeenCalled();
    // The per-course gate is never even consulted — the global freeze
    // short-circuits the whole pass before it.
    expect(h.isCourseInMaintenance).not.toHaveBeenCalled();
  });

  it("keeps crediting quest_xp (Pass 1) even while frozen, and defers the on-chain row", async () => {
    h.rows = [
      {
        id: "r-quest",
        action_type: "quest_xp",
        reference_id: "quest-daily-1",
        retry_count: 0,
        payload: { xpAmount: 25, memo: "daily_quest:quest-daily-1" },
      },
      {
        id: "r-ach",
        action_type: "achievement",
        reference_id: "achievement-first",
        retry_count: 0,
        payload: { achievementId: "achievement-first", walletAddress: "W" },
      },
    ];
    h.isPlatformFrozen.mockResolvedValue(true);
    h.awardXp.mockReturnValue({ data: 25, error: null });

    await retryPendingOnchainActions(USER_ID);

    // quest_xp credited + resolved (DB-only, never frozen).
    expect(h.awardXp).toHaveBeenCalledWith(
      expect.objectContaining({
        p_idempotency_key: "quest-daily-1",
        p_source: "quest", // #736 — Pass 1 credits daily-quest XP
      })
    );
    expect(typeof patchFor("r-quest")?.resolved_at).toBe("string");
    // The on-chain achievement row is deferred.
    expect(patchFor("r-ach")?.last_error).toBe("platform-frozen");
    expect(h.awardAchievement).not.toHaveBeenCalled();
  });

  it("does NOT defer when the platform is not frozen (xp row resolves normally)", async () => {
    h.rows = [
      {
        id: "r-xp-ok",
        action_type: "xp",
        reference_id: "lesson-2",
        retry_count: 0,
        payload: { lessonId: "lesson-2", xpAmount: 50 },
      },
    ];
    h.isPlatformFrozen.mockResolvedValue(false);
    h.awardXp.mockReturnValue({ data: 50, error: null });

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-xp-ok");
    expect(patch?.last_error).not.toBe("platform-frozen");
    expect(typeof patch?.resolved_at).toBe("string");
  });
});

// ---------------------------------------------------------------------------
// LX-E2 — the login drainer is a THIRD credential-mint path. A `certificate`
// row queued by the webhook (deploy save lagged behind finalize) must not be
// minted ungated on the next drain: the same capstone gate runs here, and a
// missing/indeterminate deploy DEFERS without burning a retry (so it lands the
// moment the verified deploy row appears, and never before).
// ---------------------------------------------------------------------------

describe("retryPendingOnchainActions — capstone credential gate (LX-E2)", () => {
  it("defers a capstone certificate row when deploy is required, WITHOUT bumping retry_count or minting", async () => {
    h.rows = [
      {
        id: "r-cap-cert",
        action_type: "certificate",
        reference_id: "course-building-first-program",
        retry_count: 1,
        payload: { courseId: "course-building-first-program" },
      },
    ];
    h.fetchEnrollment.mockResolvedValue({
      completed_at: 1,
      credential_asset: null,
    });
    h.checkCapstoneCredentialGate.mockResolvedValue({
      status: "deploy_required",
    });

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-cap-cert");
    expect(patch).toBeDefined();
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBeUndefined();
    expect(String(patch?.last_error)).toContain(
      "capstone-gate-deploy_required"
    );
    // Deferred BEFORE any mint machinery — no credential derived or issued.
    expect(h.getCourseById).not.toHaveBeenCalled();
  });

  it("fails closed (defers, never mints) when the deploy state is indeterminate", async () => {
    h.rows = [
      {
        id: "r-cap-cert-ind",
        action_type: "certificate",
        reference_id: "course-building-first-program",
        retry_count: 0,
        payload: { courseId: "course-building-first-program" },
      },
    ];
    h.fetchEnrollment.mockResolvedValue({
      completed_at: 1,
      credential_asset: null,
    });
    h.checkCapstoneCredentialGate.mockResolvedValue({
      status: "indeterminate",
    });

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-cap-cert-ind");
    expect(patch?.retry_count).toBeUndefined();
    expect(String(patch?.last_error)).toContain("capstone-gate-indeterminate");
    expect(h.getCourseById).not.toHaveBeenCalled();
  });

  it.each([
    ["deploy_required", 31],
    ["deploy_required", 40],
  ] as const)(
    "resolves a %s capstone row on its 32nd attempt or later (attempt_count %i before the claim) with a marker",
    async (status, attempts) => {
      h.rows = [
        {
          id: "r-cap-expired",
          action_type: "certificate",
          reference_id: "course-building-first-program",
          retry_count: 0,
          attempt_count: attempts,
          payload: { courseId: "course-building-first-program" },
        },
      ];
      h.fetchEnrollment.mockResolvedValue({
        completed_at: 1,
        credential_asset: null,
      });
      h.checkCapstoneCredentialGate.mockResolvedValue({ status });

      await retryPendingOnchainActions(USER_ID);

      const patch = patchFor("r-cap-expired");
      expect(patch?.resolved_at).toBeDefined();
      expect(patch?.retry_count).toBeUndefined();
      expect(patch?.last_error).toBe(
        `capstone-gate-expired:${status}:course-building-first-program`
      );
      expect(h.getCourseById).not.toHaveBeenCalled();
    }
  );

  it("defers an indeterminate capstone row past its 32nd attempt: a failed read never expires a row", async () => {
    h.rows = [
      {
        id: "r-cap-unread",
        action_type: "certificate",
        reference_id: "course-building-first-program",
        retry_count: 0,
        attempt_count: 40,
        payload: { courseId: "course-building-first-program" },
      },
    ];
    h.fetchEnrollment.mockResolvedValue({
      completed_at: 1,
      credential_asset: null,
    });
    h.checkCapstoneCredentialGate.mockResolvedValue({
      status: "indeterminate",
    });

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-cap-unread");
    expect(patch?.resolved_at).toBeUndefined();
    expect(String(patch?.last_error)).toContain("capstone-gate-indeterminate");
  });

  it("still defers a capstone row before its 32nd attempt", async () => {
    h.rows = [
      {
        id: "r-cap-31st",
        action_type: "certificate",
        reference_id: "course-building-first-program",
        retry_count: 0,
        attempt_count: 30,
        payload: { courseId: "course-building-first-program" },
      },
    ];
    h.fetchEnrollment.mockResolvedValue({
      completed_at: 1,
      credential_asset: null,
    });
    h.checkCapstoneCredentialGate.mockResolvedValue({
      status: "deploy_required",
    });

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-cap-31st");
    expect(patch?.resolved_at).toBeUndefined();
    expect(String(patch?.last_error)).toContain(
      "capstone-gate-deploy_required"
    );
  });

  it("proceeds past the gate to mint machinery once the deploy is verified", async () => {
    h.rows = [
      {
        id: "r-cap-cert-ok",
        action_type: "certificate",
        reference_id: "course-building-first-program",
        retry_count: 0,
        payload: { courseId: "course-building-first-program" },
      },
    ];
    h.fetchEnrollment.mockResolvedValue({
      completed_at: 1,
      credential_asset: null,
    });
    h.checkCapstoneCredentialGate.mockResolvedValue({ status: "allowed" });
    // Gate passed → the drainer reads the content bundle. Return null so it
    // stops there (bumps retry) instead of needing the full mint mocked; the
    // point is only that the gate did NOT block.
    h.getCourseById.mockResolvedValue(null);

    await retryPendingOnchainActions(USER_ID);

    expect(h.getCourseById).toHaveBeenCalledWith(
      "course-building-first-program"
    );
    const patch = patchFor("r-cap-cert-ok");
    expect(String(patch?.last_error ?? "")).not.toContain("capstone-gate");
  });
});

// ---------------------------------------------------------------------------
// Quest XP on-chain leg. A daily-quest credit is DB-only (Pass 1, wallet-less);
// when the learner HAS a linked wallet the credit also enqueues a
// `quest_xp_mint` row, and Pass 2 mints the same XP as soulbound Token-2022
// supply and stamps the signature onto the xp_transactions row so the Activity
// feed can link it. The DB credit is never blocked or clawed back by any of it.
// ---------------------------------------------------------------------------

describe("retryPendingOnchainActions — quest XP on-chain leg", () => {
  const questRow = {
    id: "r-quest",
    action_type: "quest_xp",
    reference_id: "quest-daily-1:2026-08-21",
    retry_count: 0,
    payload: { xpAmount: 25, memo: "daily_quest:quest-daily-1" },
  };

  const mintRow = {
    id: "r-mint",
    action_type: "quest_xp_mint",
    reference_id: "quest-daily-1:2026-08-21",
    retry_count: 0,
    payload: { xpAmount: 25, memo: "daily_quest:quest-daily-1" },
  };

  it("credits, enqueues the mint row, claims the signature, and sends once — all in one sweep", async () => {
    h.rows = [{ ...questRow }];
    h.awardXp.mockReturnValue({ data: 25, error: null });

    await retryPendingOnchainActions(USER_ID);

    // Pass 1 credited and resolved the DB row.
    expect(typeof patchFor("r-quest")?.resolved_at).toBe("string");

    // The mint row was enqueued under the SAME reference identity.
    expect(h.inserts).toHaveLength(1);
    expect(h.inserts[0]).toMatchObject({
      user_id: USER_ID,
      action_type: "quest_xp_mint",
      reference_id: "quest-daily-1:2026-08-21",
      payload: { xpAmount: 25, memo: "daily_quest:quest-daily-1" },
    });

    // Signed once, for the credited amount, to the linked wallet.
    expect(h.buildSignedRewardXpTx).toHaveBeenCalledTimes(1);
    const [recipient, amount, memo] =
      h.buildSignedRewardXpTx.mock.calls[0] ?? [];
    expect((recipient as { toBase58(): string }).toBase58()).toBe(
      "WALLET_ADDR"
    );
    expect(amount).toBe(25);
    expect(memo).toBe("daily_quest:quest-daily-1");

    // The signature was CLAIMED before anything was broadcast…
    expect(h.ledgerUpdates).toEqual([
      { id: "xptx-1", patch: { tx_signature: "MINT_SIG" } },
    ]);
    // …and then the already-signed bytes were sent exactly once.
    expect(h.sendSignedTransaction).toHaveBeenCalledTimes(1);
    expect(h.sendSignedTransaction.mock.calls[0]?.[0]).toMatchObject({
      signature: "MINT_SIG",
    });

    expect(typeof patchFor("r-mint-new")?.resolved_at).toBe("string");
  });

  it("claims the signature BEFORE sending, so a crash mid-send cannot re-mint", async () => {
    h.rows = [{ ...mintRow }];
    // Sample how many ledger writes had happened at each step. The claim is the
    // only ledger write in this flow, so the counts pin down the ordering
    // without patching anything: nothing written when we sign, one written by
    // the time we send.
    let ledgerWritesAtSign = -1;
    let ledgerWritesAtSend = -1;
    h.buildSignedRewardXpTx.mockImplementation(() => {
      ledgerWritesAtSign = h.ledgerUpdates.length;
      return Promise.resolve({
        signature: "MINT_SIG",
        rawTransaction: Buffer.from("signed-bytes"),
        blockhash: "BLOCKHASH",
        lastValidBlockHeight: 1000,
      });
    });
    h.sendSignedTransaction.mockImplementation(() => {
      ledgerWritesAtSend = h.ledgerUpdates.length;
      return Promise.resolve();
    });

    await retryPendingOnchainActions(USER_ID);

    expect(ledgerWritesAtSign).toBe(0); // signed first, nothing claimed yet
    expect(ledgerWritesAtSend).toBe(1); // claim landed before the broadcast
    expect(h.ledgerUpdates[0]).toEqual({
      id: "xptx-1",
      patch: { tx_signature: "MINT_SIG" },
    });
  });

  it("sends NOTHING when another drain won the claim race", async () => {
    h.rows = [{ ...mintRow }];
    h.claimResult = []; // conditional update matched zero rows

    await retryPendingOnchainActions(USER_ID);

    // It signed (that is how it learned the signature) but never broadcast.
    expect(h.buildSignedRewardXpTx).toHaveBeenCalledTimes(1);
    expect(h.sendSignedTransaction).not.toHaveBeenCalled();
    // The other drain owns the send, so this row resolves rather than lingering.
    expect(typeof patchFor("r-mint")?.resolved_at).toBe("string");
    expect(patchFor("r-mint")?.retry_count).toBeUndefined();
  });

  it("returns the daily cap hold of the mint it signed but never sent", async () => {
    h.rows = [{ ...mintRow }];
    h.claimResult = [];
    const hold = { kind: "xp_mint", spendDay: "2026-12-01", lamports: 10_800 };
    h.buildSignedRewardXpTx.mockResolvedValue({
      signature: "MINT_SIG",
      rawTransaction: Buffer.from("signed-bytes"),
      blockhash: "BLOCKHASH",
      lastValidBlockHeight: 1000,
      hold,
    });
    vi.mocked(releasePlatformSpend).mockClear();

    await retryPendingOnchainActions(USER_ID);

    expect(h.sendSignedTransaction).not.toHaveBeenCalled();
    expect(releasePlatformSpend).toHaveBeenCalledWith(hold);
  });

  it("mints the CREDITED amount, not the requested one, when the daily cap clamped the award", async () => {
    h.rows = [
      { ...questRow, payload: { xpAmount: 25, memo: "daily_quest:q" } },
    ];
    h.awardXp.mockReturnValue({ data: 10, error: null }); // cap clamped 25 → 10

    await retryPendingOnchainActions(USER_ID);

    expect(h.inserts[0]).toMatchObject({ payload: { xpAmount: 10 } });
    expect(h.buildSignedRewardXpTx.mock.calls[0]?.[1]).toBe(10);
  });

  it("enqueues NOTHING and mints nothing for a wallet-less learner", async () => {
    h.rows = [{ ...questRow }];
    h.walletAddress = null;
    h.awardXp.mockReturnValue({ data: 25, error: null });

    await retryPendingOnchainActions(USER_ID);

    // The DB credit still lands — wallet-less is the whole story, not a failure.
    expect(typeof patchFor("r-quest")?.resolved_at).toBe("string");
    expect(h.inserts).toHaveLength(0);
    expect(h.buildSignedRewardXpTx).not.toHaveBeenCalled();
  });

  it("does not enqueue a mint when the cap ate the whole credit (nothing landed)", async () => {
    h.rows = [{ ...questRow }];
    h.awardXp.mockReturnValue({ data: 0, error: null });

    await retryPendingOnchainActions(USER_ID);

    expect(patchFor("r-quest")?.last_error).toBe("daily-cap-deferred");
    expect(h.inserts).toHaveLength(0);
    expect(h.buildSignedRewardXpTx).not.toHaveBeenCalled();
  });

  it("logs loudly and enqueues nothing when the upsert is REJECTED (supabase-js returns, never throws)", async () => {
    h.rows = [{ ...questRow }];
    h.awardXp.mockReturnValue({ data: 25, error: null });
    h.enqueueError = {
      message:
        'new row violates check constraint "pending_onchain_actions_action_type_check"',
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await retryPendingOnchainActions(USER_ID);

    // The DB credit is unaffected — it was already resolved before the enqueue.
    expect(typeof patchFor("r-quest")?.resolved_at).toBe("string");
    // Nothing is minted, and the loss is NOT silent.
    expect(h.buildSignedRewardXpTx).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining("quest_xp_mint enqueue REJECTED")
    );
    logged.mockRestore();
  });

  it("DEFERS a quest_xp_mint row while the platform is frozen, without minting or burning a retry", async () => {
    h.rows = [{ ...mintRow, retry_count: 1 }];
    h.isPlatformFrozen.mockResolvedValue(true);

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-mint");
    expect(patch?.last_error).toBe("platform-frozen");
    expect(patch?.retry_count).toBeUndefined();
    expect(patch?.resolved_at).toBeUndefined();
    expect(h.buildSignedRewardXpTx).not.toHaveBeenCalled();
  });

  it("keeps crediting quest XP while frozen and defers the mint row it just enqueued", async () => {
    h.rows = [{ ...questRow }];
    h.isPlatformFrozen.mockResolvedValue(true);
    h.awardXp.mockReturnValue({ data: 25, error: null });

    await retryPendingOnchainActions(USER_ID);

    expect(typeof patchFor("r-quest")?.resolved_at).toBe("string");
    expect(h.inserts).toHaveLength(1);
    expect(patchFor("r-mint-new")?.last_error).toBe("platform-frozen");
    expect(h.buildSignedRewardXpTx).not.toHaveBeenCalled();
  });

  it("does NOT double-mint when the ledger row already carries a signature", async () => {
    h.rows = [{ ...mintRow }];
    h.xpLedgerRow = { id: "xptx-1", tx_signature: "EARLIER_SIG" };

    await retryPendingOnchainActions(USER_ID);

    expect(h.buildSignedRewardXpTx).not.toHaveBeenCalled();
    expect(h.sendSignedTransaction).not.toHaveBeenCalled();
    expect(h.ledgerUpdates).toHaveLength(0);
    // Still resolved — the work is done, the row must not linger.
    expect(typeof patchFor("r-mint")?.resolved_at).toBe("string");
  });

  it("does not re-enqueue a mint row that already exists (re-sweep of a credited quest)", async () => {
    h.rows = [{ ...questRow }];
    h.awardXp.mockReturnValue({ data: 25, error: null }); // idempotent re-report
    h.insertConflicts = true;

    await retryPendingOnchainActions(USER_ID);

    // The upsert is attempted (ON CONFLICT DO NOTHING) but yields no new row,
    // so this sweep mints nothing — the existing row drains on its own.
    expect(h.buildSignedRewardXpTx).not.toHaveBeenCalled();
  });

  it("refuses to mint when no xp_transactions row backs the credit", async () => {
    h.rows = [{ ...mintRow }];
    h.xpLedgerRow = null;

    await retryPendingOnchainActions(USER_ID);

    expect(h.buildSignedRewardXpTx).not.toHaveBeenCalled();
    const patch = patchFor("r-mint");
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBe(1);
  });

  it("DEFERS an amount over the minter's per-call cap instead of burning retries on a guaranteed revert", async () => {
    h.rows = [
      { ...mintRow, id: "r-mint-big", payload: { xpAmount: 101, memo: "m" } },
    ];
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await retryPendingOnchainActions(USER_ID);

    expect(h.buildSignedRewardXpTx).not.toHaveBeenCalled();
    const patch = patchFor("r-mint-big");
    // Deferral, not failure: the retry budget is untouched so an operator can
    // fix the quest definition and have it land on the next drain.
    expect(patch?.retry_count).toBeUndefined();
    expect(patch?.resolved_at).toBeUndefined();
    expect(String(patch?.last_error)).toContain("quest-mint-over-cap:101>100");
    logged.mockRestore();
  });

  it("mints an amount exactly at the per-call cap", async () => {
    h.rows = [
      { ...mintRow, id: "r-mint-100", payload: { xpAmount: 100, memo: "m" } },
    ];

    await retryPendingOnchainActions(USER_ID);

    expect(h.buildSignedRewardXpTx.mock.calls[0]?.[1]).toBe(100);
    expect(typeof patchFor("r-mint-100")?.resolved_at).toBe("string");
  });

  it("retries a malformed amount rather than deferring it", async () => {
    h.rows = [
      { ...mintRow, id: "r-mint-bad", payload: { xpAmount: "25", memo: "m" } },
    ];

    await retryPendingOnchainActions(USER_ID);

    expect(h.buildSignedRewardXpTx).not.toHaveBeenCalled();
    expect(patchFor("r-mint-bad")?.retry_count).toBe(1);
  });

  it("leaves the DB credit intact and retries when signing fails (nothing was sent)", async () => {
    h.rows = [{ ...questRow }];
    h.awardXp.mockReturnValue({ data: 25, error: null });
    h.buildSignedRewardXpTx.mockRejectedValue(new Error("rpc unavailable"));

    await retryPendingOnchainActions(USER_ID);

    // The credit stands — resolved, untouched by the chain failure.
    expect(typeof patchFor("r-quest")?.resolved_at).toBe("string");
    expect(h.ledgerUpdates).toHaveLength(0); // never claimed
    const patch = patchFor("r-mint-new");
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBe(1);
    expect(String(patch?.last_error)).toContain("rpc unavailable");
  });

  it("RELEASES the claim when the broadcast was rejected, so the mint is not forfeited", async () => {
    h.rows = [{ ...mintRow }];
    // Nothing reached the cluster — e.g. preflight revert while the program is
    // paused on-chain, which the DB freeze gate knows nothing about.
    h.sendSignedTransaction.mockRejectedValue(
      new h.TransactionNotBroadcastError("MINT_SIG", new Error("MintingPaused"))
    );

    await retryPendingOnchainActions(USER_ID);

    // Claimed, then cleared — conditionally, so it can only undo OUR claim.
    expect(h.ledgerUpdates).toEqual([
      { id: "xptx-1", patch: { tx_signature: "MINT_SIG" } },
      { id: "xptx-1", patch: { tx_signature: null } },
    ]);
    // The row retries like any other Pass-2 failure; the next sweep sees a NULL
    // signature and mints properly instead of resolving a phantom.
    const patch = patchFor("r-mint");
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBe(1);
    expect(String(patch?.last_error)).toContain("not broadcast");
  });

  it("KEEPS the claim when confirmation fails (ambiguous — the tx may have landed)", async () => {
    h.rows = [{ ...mintRow }];
    h.sendSignedTransaction.mockRejectedValue(new Error("blockhash expired"));

    await retryPendingOnchainActions(USER_ID);

    // Exactly one ledger write: the claim. No release — re-minting is the
    // danger here, not forfeiting.
    expect(h.ledgerUpdates).toEqual([
      { id: "xptx-1", patch: { tx_signature: "MINT_SIG" } },
    ]);
    const patch = patchFor("r-mint");
    expect(patch?.retry_count).toBe(1);
    expect(String(patch?.last_error)).toContain("MINT_SIG");
    expect(String(patch?.last_error)).toContain("verify on-chain");
  });

  it("KEEPS the claim on any send failure that is not a proven node rejection", async () => {
    h.rows = [{ ...mintRow }];
    // A transport failure surfaces as a plain Error, NOT
    // TransactionNotBroadcastError — the node may already have forwarded the
    // transaction, so releasing here would let the next sweep mint again.
    h.sendSignedTransaction.mockRejectedValue(new Error("ECONNRESET"));

    await retryPendingOnchainActions(USER_ID);

    expect(h.ledgerUpdates).toEqual([
      { id: "xptx-1", patch: { tx_signature: "MINT_SIG" } },
    ]);
    expect(patchFor("r-mint")?.retry_count).toBe(1);
  });

  it("resolves the kept-claim row on the next sweep instead of minting again", async () => {
    // The sweep after an ambiguous failure: the claim is still there.
    h.rows = [{ ...mintRow, retry_count: 1 }];
    h.xpLedgerRow = { id: "xptx-1", tx_signature: "MINT_SIG" };

    await retryPendingOnchainActions(USER_ID);

    expect(h.buildSignedRewardXpTx).not.toHaveBeenCalled();
    expect(h.sendSignedTransaction).not.toHaveBeenCalled();
    expect(typeof patchFor("r-mint")?.resolved_at).toBe("string");
  });

  it("does not send when the claim write itself errors", async () => {
    h.rows = [{ ...mintRow }];
    h.stampShouldError = true;

    await retryPendingOnchainActions(USER_ID);

    expect(h.sendSignedTransaction).not.toHaveBeenCalled();
    const patch = patchFor("r-mint");
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The stuck-row shapes actually found in prod on 2026-08-24.
//
// 20 achievement rows and 3 quest_xp_mint rows sat unresolved for up to four
// weeks with retry_count 0 — the drain had never once processed them, because
// the login routes fired it as a detached promise that the serverless runtime
// kills at response. These feed the drain each row exactly as it sits in the
// table and assert it dispatches to the right handler and settles.
// ---------------------------------------------------------------------------

describe("retryPendingOnchainActions — prod stuck rows (2026-08-24)", () => {
  it("resolves an achievement row whose receipt is already on-chain, without re-awarding", async () => {
    // The real shape: the webhook re-awarded an achievement that was already
    // on-chain, the CPI's Allocate failed with `custom program error: 0x0`, and
    // the row has carried that as last_error ever since.
    h.rows = [
      {
        id: "r-ach",
        action_type: "achievement",
        reference_id: "achievement-first-steps",
        retry_count: 0,
        payload: {
          achievementId: "achievement-first-steps",
          walletAddress: "WALLET_ADDR",
        },
      },
    ];
    h.fetchAchievementReceipt.mockResolvedValue(true);

    await retryPendingOnchainActions(USER_ID);

    // Never a second mint: the chain already has the receipt.
    expect(h.awardAchievement).not.toHaveBeenCalled();
    expect(typeof patchFor("r-ach")?.resolved_at).toBe("string");
  });

  it("awards and resolves an achievement row with no receipt yet", async () => {
    h.rows = [
      {
        id: "r-ach",
        action_type: "achievement",
        reference_id: "achievement-early-adopter",
        retry_count: 0,
        payload: {
          achievementId: "achievement-early-adopter",
          walletAddress: "WALLET_ADDR",
        },
      },
    ];
    h.fetchAchievementReceipt.mockResolvedValue(false);

    await retryPendingOnchainActions(USER_ID);

    expect(h.awardAchievement).toHaveBeenCalledWith(
      "achievement-early-adopter",
      expect.anything()
    );
    expect(typeof patchFor("r-ach")?.resolved_at).toBe("string");
  });

  it("mints a never-attempted quest_xp_mint row (last_error NULL, no claim)", async () => {
    // The 3 prod quest_xp_mint rows: last_error NULL, retry_count 0, and their
    // xp_transactions row carries NO signature. Not the #1159 phantom-claim
    // case — genuinely owed mints that were never attempted.
    h.rows = [
      {
        id: "r-mint-prod",
        action_type: "quest_xp_mint",
        reference_id: "quest-login-streak:2026-08-22",
        retry_count: 0,
        payload: { xpAmount: 40, memo: "daily_quest:quest-login-streak" },
      },
    ];
    h.xpLedgerRow = { id: "xptx-1", tx_signature: null };

    await retryPendingOnchainActions(USER_ID);

    expect(h.buildSignedRewardXpTx).toHaveBeenCalledTimes(1);
    expect(h.sendSignedTransaction).toHaveBeenCalledTimes(1);
    expect(typeof patchFor("r-mint-prod")?.resolved_at).toBe("string");
  });

  it("bumps retry_count and records a usable error when the award genuinely fails", async () => {
    h.rows = [
      {
        id: "r-ach",
        action_type: "achievement",
        reference_id: "achievement-first-steps",
        retry_count: 0,
        payload: { achievementId: "achievement-first-steps" },
      },
    ];
    h.fetchAchievementReceipt.mockResolvedValue(false);
    // Anchor's post-broadcast failure path destroys the message; the queue must
    // not persist the bare "Unknown action 'undefined'" sentinel.
    h.awardAchievement.mockRejectedValue(
      new Error("Unknown action 'undefined'")
    );

    await retryPendingOnchainActions(USER_ID);

    const patch = patchFor("r-ach");
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBe(1);
    expect(patch?.last_error).not.toBe("Unknown action 'undefined'");
    expect(patch?.last_error).toContain("after broadcast");
  });

  it("says so loudly when a row exhausts its attempt budget", async () => {
    h.rows = [
      {
        id: "r-ach",
        action_type: "achievement",
        reference_id: "achievement-first-steps",
        retry_count: MAX_RETRIES - 1,
        payload: { achievementId: "achievement-first-steps" },
      },
    ];
    h.fetchAchievementReceipt.mockResolvedValue(false);
    h.awardAchievement.mockRejectedValue(new Error("rpc down"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await retryPendingOnchainActions(USER_ID);

    expect(patchFor("r-ach")?.retry_count).toBe(MAX_RETRIES);
    expect(logged.mock.calls.flat().join(" ")).toContain(
      "exhausted its 5-attempt budget"
    );
    logged.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// XP token account closed after its one platform funding. The refusal is not
// transient: retrying cannot change it until the learner recreates the
// account. So the drainer stops on it: one attempt, no in-loop retry, no retry
// budget spent, the row left unresolved with a marker. The next drain after
// the learner recreates the account goes through.
// ---------------------------------------------------------------------------
describe("retryPendingOnchainActions — closed XP token account", () => {
  const closed = () => new XpAccountClosedError("WALLET_ADDR", "MINT");

  it("stops an achievement row on the refusal without retrying it", async () => {
    h.rows = [
      {
        id: "r-ach-closed",
        action_type: "achievement",
        reference_id: "first-steps",
        retry_count: 1,
        payload: {},
      },
    ];
    h.awardAchievement.mockRejectedValue(closed());

    await retryPendingOnchainActions(USER_ID);

    expect(h.awardAchievement).toHaveBeenCalledTimes(1);
    const patch = patchFor("r-ach-closed");
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBeUndefined();
    expect(patch?.last_error).toBe("xp-account-closed");
  });

  it("stops a course_finalize row on the refusal", async () => {
    h.rows = [
      {
        id: "r-cf-closed",
        action_type: "course_finalize",
        reference_id: "course-1",
        retry_count: 0,
        payload: { courseId: "course-1", xpAmount: 100 },
      },
    ];
    h.fetchEnrollment.mockResolvedValue({ completed_at: null });
    h.finalizeCourse.mockRejectedValue(closed());

    await retryPendingOnchainActions(USER_ID);

    expect(h.finalizeCourse).toHaveBeenCalledTimes(1);
    // The bonus waits with the finalize; it is not credited past the stop.
    expect(h.awardXp).not.toHaveBeenCalled();
    const patch = patchFor("r-cf-closed");
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBeUndefined();
    expect(patch?.last_error).toBe("xp-account-closed");
  });

  it("stops a quest_xp_mint row before claiming or sending anything", async () => {
    h.rows = [
      {
        id: "r-mint-closed",
        action_type: "quest_xp_mint",
        reference_id: "quest-daily-1:2026-08-21",
        retry_count: 0,
        payload: { xpAmount: 25, memo: "daily_quest:quest-daily-1" },
      },
    ];
    h.buildSignedRewardXpTx.mockRejectedValue(closed());

    await retryPendingOnchainActions(USER_ID);

    expect(h.ledgerUpdates).toHaveLength(0);
    expect(h.sendSignedTransaction).not.toHaveBeenCalled();
    const patch = patchFor("r-mint-closed");
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBeUndefined();
    expect(patch?.last_error).toBe("xp-account-closed");
  });

  it("defers a funding still in flight without spending a retry", async () => {
    h.rows = [
      {
        id: "r-ach-inflight",
        action_type: "achievement",
        reference_id: "first-steps",
        retry_count: 1,
        payload: {},
      },
    ];
    h.awardAchievement.mockRejectedValue(
      new XpAccountFundingInFlightError("WALLET_ADDR")
    );

    await retryPendingOnchainActions(USER_ID);

    expect(h.awardAchievement).toHaveBeenCalledTimes(1);
    const patch = patchFor("r-ach-inflight");
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBeUndefined();
    expect(patch?.last_error).toBe("xp-account-funding-in-flight");
  });

  it("still retries an ordinary failure", async () => {
    h.rows = [
      {
        id: "r-ach-flaky",
        action_type: "achievement",
        reference_id: "first-steps",
        retry_count: 1,
        payload: {},
      },
    ];
    h.awardAchievement.mockRejectedValue(new Error("rpc down"));

    await retryPendingOnchainActions(USER_ID);

    expect(h.awardAchievement).toHaveBeenCalledTimes(3);
    expect(patchFor("r-ach-flaky")?.retry_count).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// A daily spend cap or the balance floor refused the send before it signed.
// Deferred like the platform freeze: one attempt, no in-loop retry, no retry
// budget spent, the row left unresolved with a marker for a later drain.
// ---------------------------------------------------------------------------
describe("retryPendingOnchainActions — platform spend refused", () => {
  const refused = (kind: "achievement" | "xp_mint") =>
    new PlatformSpendRefusedError(kind, "cap");

  it("defers an achievement row without retrying it", async () => {
    h.rows = [
      {
        id: "r-ach-refused",
        action_type: "achievement",
        reference_id: "first-steps",
        retry_count: 1,
        payload: {},
      },
    ];
    h.awardAchievement.mockRejectedValue(refused("achievement"));

    await retryPendingOnchainActions(USER_ID);

    expect(h.awardAchievement).toHaveBeenCalledTimes(1);
    const patch = patchFor("r-ach-refused");
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBeUndefined();
    expect(patch?.last_error).toBe("platform-spend-refused");
  });

  it("defers a quest_xp_mint row before claiming or sending anything", async () => {
    h.rows = [
      {
        id: "r-mint-refused",
        action_type: "quest_xp_mint",
        reference_id: "quest-daily-1:2026-12-01",
        retry_count: 0,
        payload: { xpAmount: 25, memo: "daily_quest:quest-daily-1" },
      },
    ];
    h.buildSignedRewardXpTx.mockRejectedValue(refused("xp_mint"));

    await retryPendingOnchainActions(USER_ID);

    expect(h.ledgerUpdates).toHaveLength(0);
    expect(h.sendSignedTransaction).not.toHaveBeenCalled();
    const patch = patchFor("r-mint-refused");
    expect(patch?.resolved_at).toBeUndefined();
    expect(patch?.retry_count).toBeUndefined();
    expect(patch?.last_error).toBe("platform-spend-refused");
  });
});
