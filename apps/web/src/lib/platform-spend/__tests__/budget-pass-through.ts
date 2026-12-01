import { vi } from "vitest";
import type { SpendHold, SpendRequest } from "../spend-cost";

/**
 * A stand-in for `@/lib/platform-spend/budget` that books every request and
 * releases silently, for tests of a send path that are not about the caps:
 *
 *   vi.mock("@/lib/platform-spend/budget", () =>
 *     import("@/lib/platform-spend/__tests__/budget-pass-through")
 *   );
 *
 * Import the mocked module to assert on, or override, the calls.
 */
export const reservePlatformSpend = vi.fn(
  async (_connection: unknown, request: SpendRequest): Promise<SpendHold> => ({
    kind: request.kind,
    spendDay: "2026-12-01",
    lamports: request.lamports,
  })
);

export const releasePlatformSpend = vi.fn(
  async (_hold: SpendHold): Promise<void> => undefined
);
