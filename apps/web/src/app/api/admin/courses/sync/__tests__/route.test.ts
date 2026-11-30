/* eslint-disable import/order -- vi.mock calls must precede importing the route. */
// #993 regression: a course whose bundle XP values already match the chain
// must NO-OP on sync — the old update arm pushed newXpPerLesson /
// newCreatorRewardXp unconditionally, so every sync issued an update_course
// and a freshly created course could never settle.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));

const rpc = vi.hoisted(() => ({ url: "http://localhost:8899" }));

const {
  getAccountInfo,
  fetchCourse,
  updateCoursePda,
  deployCoursePda,
  writeCourseOnChainStatus,
  writeCourseMaintenanceFlag,
  getAllCoursesAdmin,
} = vi.hoisted(() => ({
  getAccountInfo: vi.fn(),
  fetchCourse: vi.fn(),
  updateCoursePda: vi.fn(),
  deployCoursePda: vi.fn(),
  writeCourseOnChainStatus: vi.fn(),
  writeCourseMaintenanceFlag: vi.fn(),
  getAllCoursesAdmin: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidateTag: vi.fn() }));
vi.mock("@/lib/env.server", () => ({
  serverEnv: {
    get SOLANA_RPC_URL() {
      return rpc.url;
    },
  },
}));
vi.mock("@/lib/admin/auth", () => ({
  requireAdminAuth: vi.fn(() => ({ userId: "admin-user-1" })),
  adminUnauthorizedResponse: vi.fn(),
  AdminAuthError: class AdminAuthError extends Error {},
}));
vi.mock("@/lib/platform/freeze", () => ({
  isPlatformFrozen: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/platform/freeze-http", () => ({
  platformFrozenResponse: vi.fn(),
}));
vi.mock("@/lib/content/queries", () => ({
  getAllCoursesAdmin,
  COURSES_CACHE_TAG: "courses",
}));
vi.mock("@/lib/solana/academy-reads", () => ({ fetchCourse }));
vi.mock("@/lib/solana/admin-signer", () => ({
  deployCoursePda,
  updateCoursePda,
  deployCourseTrackCollection: vi.fn(),
  setCourseCollectionPda: vi.fn(),
  buildCourseCommit: vi.fn(),
}));
vi.mock("@/lib/content/deployment-writes", () => ({
  writeCourseMaintenanceFlag,
  writeCourseOnChainStatus,
  writeCourseTrackCollection: vi.fn(),
}));
vi.mock("@/lib/content/changelog-writes", () => ({
  recordCourseDeployed: vi.fn(),
  recordCourseUpdate: vi.fn(),
}));
vi.mock("@/lib/content/prior-content", () => ({
  contentShaFromTxId: vi.fn(),
  resolvePriorRemovedLessons: vi.fn(),
}));
vi.mock("@/lib/content/store", () => ({ slotsByCourseId: new Map() }));
vi.mock("@/lib/content/meta", () => ({ SYNCED_SHA: "deadbeef" }));
vi.mock("@solana/web3.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solana/web3.js")>();
  return {
    ...actual,
    Connection: class {
      getAccountInfo = getAccountInfo;
    },
  };
});

import { POST } from "../route";
import { PublicKey } from "@solana/web3.js";

const COURSE_ID = "course-btc-to-sol-evolution";

/** A bundle course that passes getMissingCourseFields (the real one runs). */
function bundleCourse(overrides: Record<string, unknown> = {}) {
  return {
    _id: COURSE_ID,
    title: "BTC to SOL",
    slug: "btc-to-sol",
    difficulty: "beginner",
    lessonCount: 10,
    xpPerLesson: 20,
    creatorRewardXp: 30,
    trackId: 1,
    trackLevel: 1,
    prerequisiteCourse: null,
    creatorWallet: "3WECquwCtcKVRYNWBPFWE28ag3b1CDKchLZPXxifAJzQ",
    onChainStatus: { status: "synced", coursePda: null },
    ...overrides,
  };
}

/** On-chain decode matching the bundle values above. */
function decodedCourse(overrides: Record<string, unknown> = {}) {
  return {
    course_id: COURSE_ID,
    creator: new PublicKey(bundleCourse().creatorWallet),
    difficulty: 1,
    track_id: 1,
    track_level: 1,
    prerequisite: null,
    total_completions: 0,
    total_enrollments: 0,
    is_active: true,
    xp_per_lesson: 20,
    creator_reward_xp: 30,
    collection: PublicKey.default,
    activeLessons: [0n, 0n, 0n, 0n],
    content_tx_id: new Array(32).fill(0),
    version: 1,
    liveLessonCount: 10,
    ...overrides,
  };
}

function syncRequest(extra: Record<string, unknown> = {}): NextRequest {
  return new NextRequest("https://app.test/api/admin/courses/sync", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ courseId: COURSE_ID, ...extra }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  rpc.url = "http://localhost:8899";
  getAllCoursesAdmin.mockResolvedValue([bundleCourse()]);
  getAccountInfo.mockResolvedValue({ data: Buffer.alloc(253) });
  fetchCourse.mockResolvedValue(decodedCourse());
  writeCourseOnChainStatus.mockResolvedValue(undefined);
  writeCourseMaintenanceFlag.mockResolvedValue(undefined);
  updateCoursePda.mockResolvedValue({ success: true, signature: "SIG" });
});

describe("POST /api/admin/courses/sync — #993 no-op regression", () => {
  it("no-ops when bundle XP values match the chain", async () => {
    const res = await POST(syncRequest());
    const body = (await res.json()) as { action?: string };

    expect(body.action).toBe("noop");
    expect(updateCoursePda).not.toHaveBeenCalled();
  });

  it("updates only the field that actually differs", async () => {
    fetchCourse.mockResolvedValue(decodedCourse({ xp_per_lesson: 10 }));

    const res = await POST(syncRequest());
    const body = (await res.json()) as {
      action?: string;
      fieldsUpdated?: string[];
    };

    expect(body.action).toBe("updated");
    expect(body.fieldsUpdated).toEqual(["newXpPerLesson"]);
    expect(updateCoursePda).toHaveBeenCalledWith(
      expect.objectContaining({ newXpPerLesson: 20 })
    );
    expect(updateCoursePda.mock.calls[0]![0]).not.toHaveProperty(
      "newCreatorRewardXp"
    );
  });

  it("409s when the account vanishes between the two reads", async () => {
    fetchCourse.mockResolvedValue(null);

    const res = await POST(syncRequest());

    expect(res.status).toBe(409);
    expect(updateCoursePda).not.toHaveBeenCalled();
  });

  it("says it couldn't read the on-chain course when the read fails, and writes nothing", async () => {
    fetchCourse.mockRejectedValue(new Error("429 Too Many Requests"));

    const res = await POST(syncRequest());
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(400);
    expect(body.error).toBe(
      "Couldn't read the on-chain course. Try the sync again; if it keeps failing, check the course on the status screen."
    );
    expect(body.error).not.toMatch(/pre-migration|192-byte/);
    expect(updateCoursePda).not.toHaveBeenCalled();
  });
});

describe("POST /api/admin/courses/sync — mainnet course identity guard", () => {
  it("returns 400 with the error id when deployCoursePda refuses the create", async () => {
    // Course PDA absent → the create branch.
    getAccountInfo.mockResolvedValue(null);
    deployCoursePda.mockResolvedValue({
      success: false,
      error: "Refused on mainnet: ...",
      errorId: "COURSE_IDENTITY_001",
    });

    const res = await POST(syncRequest());
    const body = (await res.json()) as { error?: string; errorId?: string };

    expect(res.status).toBe(400);
    expect(body.errorId).toBe("COURSE_IDENTITY_001");
    expect(body.error).toBe("Refused on mainnet: ...");
    expect(writeCourseOnChainStatus).not.toHaveBeenCalled();
  });

  it("keeps any other create failure a 500 without an error id", async () => {
    getAccountInfo.mockResolvedValue(null);
    deployCoursePda.mockResolvedValue({ success: false, error: "rpc down" });

    const res = await POST(syncRequest());
    const body = (await res.json()) as { error?: string; errorId?: string };

    expect(res.status).toBe(500);
    expect(body.errorId).toBeUndefined();
  });
});

describe("POST /api/admin/courses/sync — collection metadata URI", () => {
  it("refuses before creating the course when the origin can't be pinned", async () => {
    // The test env's NEXT_PUBLIC_APP_URL is http://localhost:3000; against a
    // devnet RPC that origin must never reach a collection.
    rpc.url = "https://api.devnet.solana.com";
    getAccountInfo.mockResolvedValue(null);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await POST(syncRequest());

    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toMatch(
      /loopback origin/
    );
    expect(deployCoursePda).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("POST /api/admin/courses/sync — recreate-required courses", () => {
  const OTHER_WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

  it("refuses a plain sync when an immutable field differs, before any write", async () => {
    fetchCourse.mockResolvedValue(
      decodedCourse({ creator: new PublicKey(OTHER_WALLET), xp_per_lesson: 10 })
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await POST(syncRequest());
    const body = (await res.json()) as {
      error?: string;
      immutableFields?: string[];
    };

    expect(res.status).toBe(409);
    expect(body.immutableFields).toEqual(["creator"]);
    expect(body.error).toMatch(/needs a recreate/);
    expect(updateCoursePda).not.toHaveBeenCalled();
    expect(writeCourseMaintenanceFlag).not.toHaveBeenCalled();
    expect(writeCourseOnChainStatus).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("lists every blocking field", async () => {
    fetchCourse.mockResolvedValue(
      decodedCourse({ difficulty: 3, liveLessonCount: 12 })
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await POST(syncRequest());
    const body = (await res.json()) as { immutableFields?: string[] };

    expect(res.status).toBe(409);
    expect(body.immutableFields).toEqual(
      expect.arrayContaining(["difficulty", "lessonCount"])
    );
  });

  it("lets a legacy track-0 course sync on devnet", async () => {
    rpc.url = "https://api.devnet.solana.com";
    fetchCourse.mockResolvedValue(
      decodedCourse({ track_id: 0, track_level: 0 })
    );

    const res = await POST(syncRequest());
    const body = (await res.json()) as { immutableFields?: string[] };

    expect(body.immutableFields).toBeUndefined();
    expect(res.status).toBe(200);
  });

  it("refuses the same track-0 course off devnet", async () => {
    fetchCourse.mockResolvedValue(
      decodedCourse({ track_id: 0, track_level: 0 })
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await POST(syncRequest());
    const body = (await res.json()) as { immutableFields?: string[] };

    expect(res.status).toBe(409);
    expect(body.immutableFields).toEqual(["trackId", "trackLevel"]);
  });

  it("refuses track 0 plus another immutable field on devnet", async () => {
    rpc.url = "https://api.devnet.solana.com";
    fetchCourse.mockResolvedValue(
      decodedCourse({ track_id: 0, track_level: 0, difficulty: 2 })
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await POST(syncRequest());
    const body = (await res.json()) as { immutableFields?: string[] };

    expect(res.status).toBe(409);
    expect(body.immutableFields).toEqual(
      expect.arrayContaining(["difficulty", "trackId", "trackLevel"])
    );
  });

  it("still runs a content commit when lessonCount is the only blocking field", async () => {
    fetchCourse.mockResolvedValue(decodedCourse({ liveLessonCount: 12 }));
    vi.spyOn(console, "error").mockImplementation(() => {});

    for (const extra of [
      { commitContent: true },
      { activeLessons: ["1023", "0", "0", "0"] },
    ]) {
      const res = await POST(syncRequest(extra));
      const body = (await res.json()) as { immutableFields?: string[] };
      expect(body.immutableFields, JSON.stringify(extra)).toBeUndefined();
    }
  });

  it("refuses a plain sync when lessonCount is the only blocking field", async () => {
    fetchCourse.mockResolvedValue(decodedCourse({ liveLessonCount: 12 }));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await POST(syncRequest());
    const body = (await res.json()) as { immutableFields?: string[] };

    expect(res.status).toBe(409);
    expect(body.immutableFields).toEqual(["lessonCount"]);
  });

  it.each([
    ["creator", { creator: new PublicKey(OTHER_WALLET) }, ["creator"]],
    ["track", { track_id: 0, track_level: 0 }, ["trackId", "trackLevel"]],
    ["difficulty", { difficulty: 2 }, ["difficulty"]],
    [
      "creator and lessonCount",
      { creator: new PublicKey(OTHER_WALLET), liveLessonCount: 12 },
      ["creator", "lessonCount"],
    ],
  ])(
    "refuses a content commit on a %s diff, before any write",
    async (_label, onChain, fields) => {
      fetchCourse.mockResolvedValue(decodedCourse(onChain));
      vi.spyOn(console, "warn").mockImplementation(() => {});

      for (const extra of [
        { commitContent: true },
        { activeLessons: ["1023", "0", "0", "0"] },
      ]) {
        const res = await POST(syncRequest(extra));
        const body = (await res.json()) as { immutableFields?: string[] };
        expect(res.status, JSON.stringify(extra)).toBe(409);
        expect(body.immutableFields).toEqual(expect.arrayContaining(fields));
        expect(updateCoursePda).not.toHaveBeenCalled();
        expect(writeCourseMaintenanceFlag).not.toHaveBeenCalled();
      }
    }
  );
});
