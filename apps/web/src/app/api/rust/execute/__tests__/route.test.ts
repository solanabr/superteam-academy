/* eslint-disable import/order -- vi.mock calls must precede importing the route. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isRateLimited:
    vi.fn<
      (
        ns: string,
        key: string,
        opts: { failClosed?: boolean }
      ) => Promise<boolean>
    >(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: h.getUser } }),
}));
vi.mock("@/lib/rate-limit", () => ({ isRateLimited: h.isRateLimited }));
vi.mock("@/lib/logging", () => ({ logError: vi.fn() }));

import { POST } from "../route";

const fetchMock = vi.fn();

function req(): NextRequest {
  return new NextRequest("http://localhost/api/rust/execute", {
    method: "POST",
    body: JSON.stringify({ code: 'fn main() { println!("hi"); }' }),
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
  h.isRateLimited.mockResolvedValue(false);
  fetchMock.mockResolvedValue(
    new Response(
      JSON.stringify({
        success: true,
        exitDetail: "",
        stdout: "hi\n",
        stderr: "",
      }),
      { status: 200 }
    )
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /api/rust/execute — rate limit", () => {
  it("fails closed: a limiter store error refuses with no upstream call", async () => {
    // isRateLimited's own contract on a store error: deny only when the
    // caller set failClosed (lib/__tests__/rate-limit.test.ts).
    h.isRateLimited.mockImplementation(
      async (_ns, _key, opts) => opts.failClosed === true
    );

    const res = await POST(req());

    expect(res.status).toBe(429);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("runs the code when the limiter allows it", async () => {
    const res = await POST(req());

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
