/* eslint-disable import/order -- vi.mock factories are hoisted above imports. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { Keypair } from "@solana/web3.js";

vi.mock("server-only", () => ({}));

// Every mint attempt pays for a metadata upload and a platform-paid
// transaction, so the route's limiters fail closed, one request per
// (user, course) holds the mint at a time, and a spend cap refusal answers
// like a freeze.

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isRateLimited: vi.fn(),
  releaseRateLimit: vi.fn(),
  issueCredential: vi.fn(),
  upload: vi.fn(),
  deleteMetadata: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: h.getUser } }),
}));
vi.mock("@/lib/supabase/admin", () => {
  // One chain for every query the route makes. Awaiting it ends a query with
  // no row, `single()` returns the profile (and the new metadata row's id).
  const chain: Record<string, unknown> = {};
  for (const method of ["select", "eq", "insert", "upsert", "update"]) {
    chain[method] = () => chain;
  }
  chain.single = async () => ({
    data: {
      wallet_address: "11111111111111111111111111111111",
      username: "learner",
      id: "meta-1",
    },
    error: null,
  });
  chain.maybeSingle = async () => ({ data: null, error: null });
  chain.delete = () => ({ eq: h.deleteMetadata });
  chain.then = (resolve: (v: unknown) => unknown) =>
    resolve({ data: null, count: 0, error: null });
  return { createAdminClient: () => ({ from: () => chain }) };
});
vi.mock("@/lib/content/queries", () => ({
  getCourseById: async () => ({ title: "Course One" }),
}));
vi.mock("@/lib/solana/academy-program", () => ({
  issueCredential: h.issueCredential,
  getConnection: () => ({}),
  describeProgramError: () => "unknown",
}));
vi.mock("@/lib/solana/academy-reads", () => ({
  fetchEnrollment: async () => ({
    completed_at: new Date().toISOString(),
    credential_asset: null,
  }),
  fetchCourse: async () => ({
    collection: Keypair.generate().publicKey.toBase58(),
    xp_per_lesson: 10,
    liveLessonCount: 3,
    version: 1,
  }),
}));
vi.mock("@/lib/solana/pda", () => ({ getProgramId: () => "program-id" }));
vi.mock("@/lib/solana/arweave", () => ({
  uploadCertificateMetadata: h.upload,
}));
vi.mock("@/lib/solana/credential-metadata", () => ({
  capCredentialName: (n: string) => n,
}));
vi.mock("@/lib/metadata/pinned-uri", () => ({
  credentialMetadataUri: (id: string) => `https://app.test/meta/${id}`,
  onChainSiteUrl: (path: string) => `https://app.test${path}`,
}));
vi.mock("@/lib/rate-limit", () => ({
  isRateLimited: h.isRateLimited,
  getClientIp: () => "203.0.113.7",
  releaseRateLimit: h.releaseRateLimit,
}));
vi.mock("@/lib/content/deployments", () => ({
  isCourseInMaintenance: async () => false,
}));
vi.mock("@/lib/platform/freeze", () => ({
  isPlatformFrozen: async () => false,
}));
vi.mock("@/lib/platform/freeze-http", () => ({
  platformFrozenResponse: () =>
    new Response(JSON.stringify({ maintenance: true }), { status: 503 }),
}));
vi.mock("@/lib/credentials/capstone-gate", () => ({
  checkCapstoneCredentialGate: async () => ({ status: "not_capstone" }),
}));
vi.mock("@/lib/logging", () => ({ logError: vi.fn() }));

import { PlatformSpendRefusedError } from "@/lib/platform-spend/spend-cost";
import { POST } from "../route";

type LimitOpts = { maxTokens: number; failClosed?: boolean };

function req(): NextRequest {
  return new NextRequest("http://localhost/api/certificates/mint", {
    method: "POST",
    body: JSON.stringify({ courseId: "course-1" }),
    headers: { "content-type": "application/json" },
  });
}

function limiterCalls() {
  return h.isRateLimited.mock.calls as Array<[string, string, LimitOpts]>;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.getUser.mockResolvedValue({
    data: { user: { id: "user-1" } },
    error: null,
  });
  h.isRateLimited.mockResolvedValue(false);
  h.upload.mockResolvedValue("https://gateway.irys.xyz/abc");
  h.issueCredential.mockResolvedValue({
    signature: "sig-1",
    mintAddress: Keypair.generate().publicKey,
  });
});

describe("POST /api/certificates/mint — spend guards", () => {
  it("passes failClosed to every limiter", async () => {
    const res = await POST(req());
    expect(res.status).toBe(200);
    expect(limiterCalls().map(([ns]) => ns)).toEqual([
      "certificates:mint",
      "certificates:mint:ip",
      "certificates:mint:inflight",
    ]);
    for (const [, , opts] of limiterCalls()) {
      expect(opts.failClosed).toBe(true);
    }
  });

  it("refuses without uploading when the limiter store errors", async () => {
    // isRateLimited's own contract on a store error: deny only when the
    // caller set failClosed (lib/__tests__/rate-limit.test.ts).
    h.isRateLimited.mockImplementation(
      async (_ns: string, _key: string, opts: LimitOpts) =>
        opts.failClosed === true
    );
    const res = await POST(req());
    expect(res.status).toBe(429);
    expect(h.upload).not.toHaveBeenCalled();
    expect(h.issueCredential).not.toHaveBeenCalled();
  });

  it("holds a one-token lock per (user, course) and returns it after the mint", async () => {
    await POST(req());
    const lock = limiterCalls().find(
      ([ns]) => ns === "certificates:mint:inflight"
    );
    expect(lock?.[1]).toBe("user-1:course-1");
    expect(lock?.[2].maxTokens).toBe(1);
    expect(h.releaseRateLimit).toHaveBeenCalledWith(
      "certificates:mint:inflight",
      "user-1:course-1"
    );
  });

  it("refuses a concurrent mint for the same course without uploading", async () => {
    h.isRateLimited.mockImplementation(
      async (ns: string) => ns === "certificates:mint:inflight"
    );
    const res = await POST(req());
    expect(res.status).toBe(429);
    await expect(res.json()).resolves.toMatchObject({
      reason: "mint_in_progress",
    });
    expect(h.upload).not.toHaveBeenCalled();
    // The lock belongs to the other request.
    expect(h.releaseRateLimit).not.toHaveBeenCalled();
  });

  it("returns the lock when the mint fails", async () => {
    h.issueCredential.mockRejectedValue(new Error("rpc down"));
    const res = await POST(req());
    expect(res.status).toBe(500);
    expect(h.releaseRateLimit).toHaveBeenCalledTimes(1);
  });

  it("answers like a freeze when the credential cap or the floor refuses", async () => {
    h.issueCredential.mockRejectedValue(
      new PlatformSpendRefusedError("credential", "cap")
    );
    const res = await POST(req());
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ maintenance: true });
    // The metadata row of the refused mint is removed, and the lock returned.
    expect(h.deleteMetadata).toHaveBeenCalledWith("id", "meta-1");
    expect(h.releaseRateLimit).toHaveBeenCalledTimes(1);
  });
});
