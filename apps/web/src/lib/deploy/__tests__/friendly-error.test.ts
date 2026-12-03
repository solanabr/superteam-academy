import { describe, it, expect } from "vitest";
import messages from "@/messages/en.json";
import { toFriendlyError, type FriendlyErrorKey } from "../friendly-error";

describe("toFriendlyError", () => {
  it("maps the wallet service throttle to an automatic wait", () => {
    const friendly = toFriendlyError(new Error("WalletApiError: Rate limited"));
    expect(friendly).toEqual({
      key: "walletRateLimited",
      params: {},
      action: "wait",
    });
  });

  it("maps a dead session to re-authentication", () => {
    expect(toFriendlyError(new Error("Session expired")).key).toBe(
      "sessionExpired"
    );
    expect(toFriendlyError(new Error("user is not authenticated")).action).toBe(
      "reauth"
    );
  });

  it("maps a missing build to a rebuild", () => {
    expect(toFriendlyError("Build not found (404)").key).toBe("buildExpired");
    expect(toFriendlyError("build expired").action).toBe("rebuild");
  });

  it("maps insufficient funds to funding, carrying the shortfall", () => {
    const friendly = toFriendlyError(
      new Error(
        "Attempt to debit an account but found no record of a prior credit"
      ),
      { shortfallSol: 1.5 }
    );
    expect(friendly.key).toBe("insufficientSol");
    expect(friendly.params.amount).toBe("1.50");
    expect(friendly.action).toBe("fund");
  });

  it("maps an expired blockhash or timeout to a resume", () => {
    expect(toFriendlyError("Blockhash not found").action).toBe("resume");
    expect(
      toFriendlyError("Transaction was not confirmed in 30.00 seconds").key
    ).toBe("blockhashExpired");
  });

  it("keeps an unmapped message only as details", () => {
    const friendly = toFriendlyError(new Error("kaboom 7"));
    expect(friendly.key).toBe("unknown");
    expect(friendly.action).toBe("retry");
    expect(friendly.raw).toBe("kaboom 7");
  });

  it("never carries a raw message on a mapped failure", () => {
    const raws = [
      ["WalletApiError: Rate limited", {}],
      ["Session expired", {}],
      ["Build not found (404)", {}],
      ["insufficient funds for rent", {}],
      ["Blockhash not found", {}],
    ] as const;
    for (const [message, ctx] of raws) {
      expect(toFriendlyError(message, ctx).raw).toBeUndefined();
    }
  });

  it("has copy for every key it can produce", () => {
    const en: Record<string, string> = messages.deploy.errors;
    const keys: FriendlyErrorKey[] = [
      "walletRateLimited",
      "sessionExpired",
      "buildExpired",
      "insufficientSol",
      "blockhashExpired",
      "unknown",
    ];
    for (const key of keys) {
      expect(en[key], key).toBeTruthy();
    }
  });
});
