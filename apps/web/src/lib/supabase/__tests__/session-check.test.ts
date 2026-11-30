import { describe, it, expect } from "vitest";
import {
  AuthApiError,
  AuthRetryableFetchError,
  AuthSessionMissingError,
  AuthUnknownError,
} from "@supabase/supabase-js";
import { sessionIsInvalid } from "../session-check";

describe("sessionIsInvalid", () => {
  it("no session, or a token the auth service refused → invalid (401)", () => {
    expect(sessionIsInvalid(null)).toBe(true);
    expect(sessionIsInvalid(undefined)).toBe(true);
    expect(sessionIsInvalid(new AuthSessionMissingError())).toBe(true);
    for (const status of [400, 401, 403, 404])
      expect(
        sessionIsInvalid(new AuthApiError("refused", status, undefined))
      ).toBe(true);
  });

  it("the check failed (timeout, network, 5xx, 429) → not invalid (503)", () => {
    expect(
      sessionIsInvalid(new AuthRetryableFetchError("fetch failed", 0))
    ).toBe(false);
    expect(
      sessionIsInvalid(new AuthRetryableFetchError("gateway timeout", 504))
    ).toBe(false);
    expect(sessionIsInvalid(new AuthApiError("down", 500, undefined))).toBe(
      false
    );
    expect(
      sessionIsInvalid(new AuthApiError("slow down", 429, undefined))
    ).toBe(false);
    expect(
      sessionIsInvalid(new AuthUnknownError("bad body", new Error("x")))
    ).toBe(false);
  });
});
