/* eslint-disable import/order -- vi.mock factories are hoisted above imports. */
import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));

const compile = vi.hoisted(() => ({ compilePrPreview: vi.fn() }));
vi.mock("../preview-compile", () => compile);

const limiter = vi.hoisted(() => ({ isRateLimited: vi.fn(async () => false) }));
vi.mock("@/lib/rate-limit", () => limiter);

import {
  COMPILE_LIMIT,
  getPreviewBundle,
  MAX_ENTRIES,
  PreviewThrottledError,
} from "../preview-store";

const IP = "203.0.113.7";

compile.compilePrPreview.mockImplementation((pr: number) =>
  Promise.resolve({
    head: { sha: String(pr).padStart(40, "0") },
    courses: [],
    lessonsByCourse: {},
    rawCourses: [],
    rawLessonsById: new Map(),
    l10n: {},
    xpPerLessonById: {},
    imagePaths: [`courses/c${pr}/assets/x.png`],
  })
);

describe("preview bundle cache", () => {
  it("holds at most three compiled PRs and drops the oldest", async () => {
    expect(MAX_ENTRIES).toBe(3);

    for (const pr of [1, 2, 3, 4]) await getPreviewBundle(pr, IP);
    expect(compile.compilePrPreview).toHaveBeenCalledTimes(4);

    // 2, 3 and 4 are cached; 1 was evicted when 4 arrived.
    for (const pr of [2, 3, 4]) await getPreviewBundle(pr, IP);
    expect(compile.compilePrPreview).toHaveBeenCalledTimes(4);
    await getPreviewBundle(1, IP);
    expect(compile.compilePrPreview).toHaveBeenCalledTimes(5);
  });

  it("keeps the image paths as the asset route's lookup set", async () => {
    const bundle = await getPreviewBundle(9, IP);
    expect(bundle.imagePaths.has("courses/c9/assets/x.png")).toBe(true);
  });

  it("spends a compile token on a miss and none on a hit", async () => {
    limiter.isRateLimited.mockClear();
    await getPreviewBundle(20, IP);
    expect(limiter.isRateLimited).toHaveBeenCalledExactlyOnceWith(
      "teach-preview-compile",
      IP,
      COMPILE_LIMIT
    );
    await getPreviewBundle(20, IP);
    expect(limiter.isRateLimited).toHaveBeenCalledTimes(1);
  });

  it("refuses a throttled miss without compiling", async () => {
    const calls = compile.compilePrPreview.mock.calls.length;
    limiter.isRateLimited.mockResolvedValueOnce(true);
    await expect(getPreviewBundle(30, IP)).rejects.toBeInstanceOf(
      PreviewThrottledError
    );
    expect(compile.compilePrPreview).toHaveBeenCalledTimes(calls);
  });

  it("spends a token on every attempt at a PR whose compile fails", async () => {
    limiter.isRateLimited.mockClear();
    compile.compilePrPreview.mockRejectedValueOnce(new Error("no such PR"));
    compile.compilePrPreview.mockRejectedValueOnce(new Error("no such PR"));
    await expect(getPreviewBundle(40, IP)).rejects.toThrow("no such PR");
    await expect(getPreviewBundle(40, IP)).rejects.toThrow("no such PR");
    expect(limiter.isRateLimited).toHaveBeenCalledTimes(2);
  });

  it("spends one token for requests that miss together", async () => {
    limiter.isRateLimited.mockClear();
    const calls = compile.compilePrPreview.mock.calls.length;
    // A limiter call takes a round trip; every request below arrives during it.
    limiter.isRateLimited.mockImplementationOnce(
      () => new Promise((r) => setTimeout(() => r(false), 20))
    );

    const results = await Promise.allSettled(
      Array.from({ length: 15 }, () => getPreviewBundle(50, IP))
    );

    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(limiter.isRateLimited).toHaveBeenCalledTimes(1);
    expect(compile.compilePrPreview).toHaveBeenCalledTimes(calls + 1);
  });

  it("lets a waiter from another client use its own bucket", async () => {
    limiter.isRateLimited.mockClear();
    limiter.isRateLimited.mockImplementationOnce(
      () => new Promise((r) => setTimeout(() => r(true), 20))
    );

    const [first, sameClient, otherClient] = await Promise.allSettled([
      getPreviewBundle(60, IP),
      getPreviewBundle(60, IP),
      getPreviewBundle(60, "198.51.100.9"),
    ]);

    expect(first.status).toBe("rejected");
    expect(sameClient.status).toBe("rejected");
    expect(otherClient.status).toBe("fulfilled");
    expect(limiter.isRateLimited).toHaveBeenLastCalledWith(
      "teach-preview-compile",
      "198.51.100.9",
      COMPILE_LIMIT
    );
  });
});
