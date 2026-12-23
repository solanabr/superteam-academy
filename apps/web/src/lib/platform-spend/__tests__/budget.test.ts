/* eslint-disable import/order -- vi.mock factories are hoisted above imports. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  notify: vi.fn(),
  logEvent: vi.fn(),
  env: {
    PLATFORM_SPEND_ENROLL_SPONSOR_DAILY_SOL: 1,
    PLATFORM_SPEND_XP_ACCOUNT_FUND_DAILY_SOL: 1,
    PLATFORM_SPEND_COMPLETE_LESSON_DAILY_SOL: 0.5,
    PLATFORM_SPEND_FINALIZE_DAILY_SOL: 0.5,
    PLATFORM_SPEND_CREDENTIAL_DAILY_SOL: 1,
    PLATFORM_SPEND_ACHIEVEMENT_DAILY_SOL: 2,
    PLATFORM_SPEND_XP_MINT_DAILY_SOL: 0.25,
    PLATFORM_SPEND_METADATA_UPLOAD_DAILY_SOL: 0.05,
    PLATFORM_SPEND_FLOOR_SOL: 0.05,
  },
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: h.rpc }),
}));
vi.mock("@/lib/env.server", () => ({ serverEnv: h.env }));
vi.mock("@/lib/community/moderation-notify", () => ({
  notifyModeration: h.notify,
}));
vi.mock("@/lib/solana/sponsor", () => ({ spendCluster: () => "devnet" }));
vi.mock("@/lib/logging", () => ({ logEvent: h.logEvent }));

import {
  releasePlatformSpend,
  reservePlatformSpend,
  resetPlatformSpendStateForTests,
} from "../budget";
import {
  ENROLLMENT_RENT_LAMPORTS,
  PlatformSpendRefusedError,
  rentExemptLamports,
  txFeeLamports,
  type SpendRefusal,
} from "../spend-cost";

const sponsor = Keypair.generate().publicKey;
const backend = Keypair.generate().publicKey;
const FLOOR = 0.05 * LAMPORTS_PER_SOL;

function connection(balances: Record<string, number>) {
  return {
    getBalance: vi.fn(async (pubkey: { toBase58(): string }) => {
      const value = balances[pubkey.toBase58()];
      if (value === undefined) throw new Error("rpc down");
      return value;
    }),
  };
}

/**
 * A fake `reserve_platform_spend` with the SQL contract: book the amount when
 * it fits under the cap, otherwise deny and book nothing. Also answers the
 * alert throttle and the release.
 */
function ledger(opts: { claim?: boolean } = {}) {
  const totals = new Map<string, number>();
  h.rpc.mockImplementation(
    async (fn: string, args: Record<string, unknown>) => {
      if (fn === "reserve_platform_spend") {
        const kind = args.p_kind as string;
        const amount = args.p_lamports as number;
        const total = totals.get(kind) ?? 0;
        if (total + amount > (args.p_cap_lamports as number)) {
          return {
            data: [{ allowed: false, reserved_day: "2026-12-01" }],
            error: null,
          };
        }
        totals.set(kind, total + amount);
        return {
          data: [{ allowed: true, reserved_day: "2026-12-01" }],
          error: null,
        };
      }
      if (fn === "release_platform_spend") {
        const kind = args.p_kind as string;
        totals.set(
          kind,
          Math.max(0, (totals.get(kind) ?? 0) - (args.p_lamports as number))
        );
        return { data: null, error: null };
      }
      if (fn === "claim_platform_alert") {
        return { data: opts.claim ?? true, error: null };
      }
      throw new Error(`unexpected rpc ${fn}`);
    }
  );
  return totals;
}

async function refusal(promise: Promise<unknown>): Promise<SpendRefusal> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(PlatformSpendRefusedError);
  return (err as PlatformSpendRefusedError).reason;
}

function reserveCalls() {
  return h.rpc.mock.calls.filter(([fn]) => fn === "reserve_platform_spend");
}

beforeEach(() => {
  vi.clearAllMocks();
  resetPlatformSpendStateForTests();
  h.env.PLATFORM_SPEND_FLOOR_SOL = 0.05;
  h.env.PLATFORM_SPEND_ENROLL_SPONSOR_DAILY_SOL = 1;
});

describe("costs", () => {
  it("prices rent like the runtime: (128 + bytes) × 3,480 × 2", () => {
    // The Enrollment PDA's rent, as measured on devnet.
    expect(ENROLLMENT_RENT_LAMPORTS).toBe(1_997_520);
    expect(rentExemptLamports(0)).toBe(890_880);
  });

  it("prices the fee per signature plus units at the priority price", () => {
    expect(txFeeLamports(2, 40_000, 1_000_000)).toBe(10_000 + 40_000);
    // Rounded up: a fractional lamport is charged as a whole one.
    expect(txFeeLamports(1, 3, 1)).toBe(5_001);
  });
});

describe("reservePlatformSpend", () => {
  it("books the amount and returns the hold", async () => {
    const totals = ledger();
    const hold = await reservePlatformSpend(
      connection({ [sponsor.toBase58()]: FLOOR * 10 }),
      { kind: "enroll_sponsor", lamports: 2_047_520, payers: [sponsor] }
    );
    expect(hold).toEqual({
      kind: "enroll_sponsor",
      spendDay: "2026-12-01",
      lamports: 2_047_520,
    });
    expect(totals.get("enroll_sponsor")).toBe(2_047_520);
    expect(reserveCalls()[0]![1]).toEqual({
      p_kind: "enroll_sponsor",
      p_lamports: 2_047_520,
      p_cap_lamports: LAMPORTS_PER_SOL,
    });
  });

  it("refuses at the cap, and keeps refusing until the hold fits", async () => {
    h.env.PLATFORM_SPEND_ENROLL_SPONSOR_DAILY_SOL = 0.005;
    const totals = ledger();
    const conn = connection({ [sponsor.toBase58()]: FLOOR * 10 });
    const request = {
      kind: "enroll_sponsor" as const,
      lamports: 2_047_520,
      payers: [sponsor],
    };

    // 0.005 SOL holds two sponsorships, not three.
    await reservePlatformSpend(conn, request);
    await reservePlatformSpend(conn, request);
    expect(await refusal(reservePlatformSpend(conn, request))).toBe("cap");
    expect(totals.get("enroll_sponsor")).toBe(2 * 2_047_520);

    // The operators hear about it once per throttle window.
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]![0]).toContain(
      "PLATFORM_SPEND_ENROLL_SPONSOR_DAILY_SOL"
    );
    expect(h.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "PLATFORM_SPEND_REFUSED",
        context: { kind: "enroll_sponsor", reason: "cap" },
      })
    );
  });

  it("does not notify again inside the throttle window", async () => {
    h.env.PLATFORM_SPEND_ENROLL_SPONSOR_DAILY_SOL = 0.001;
    ledger({ claim: false });
    expect(
      await refusal(
        reservePlatformSpend(connection({ [sponsor.toBase58()]: FLOOR * 10 }), {
          kind: "enroll_sponsor",
          lamports: 2_047_520,
          payers: [sponsor],
        })
      )
    ).toBe("cap");
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("refuses when a payer is under the floor, without booking", async () => {
    const totals = ledger();
    const reason = await refusal(
      reservePlatformSpend(
        connection({
          [sponsor.toBase58()]: FLOOR * 10,
          [backend.toBase58()]: FLOOR - 1,
        }),
        {
          kind: "achievement",
          lamports: 5_000_000,
          payers: [sponsor, backend],
        }
      )
    );
    expect(reason).toBe("floor");
    expect(reserveCalls()).toHaveLength(0);
    expect(totals.size).toBe(0);
    expect(h.notify.mock.calls[0]![0]).toContain(backend.toBase58());
  });

  it("allows a payer exactly at the floor", async () => {
    ledger();
    await expect(
      reservePlatformSpend(connection({ [sponsor.toBase58()]: FLOOR }), {
        kind: "complete_lesson",
        lamports: 11_000,
        payers: [sponsor],
      })
    ).resolves.toMatchObject({ kind: "complete_lesson" });
  });

  it("skips the balance read when the floor is 0", async () => {
    h.env.PLATFORM_SPEND_FLOOR_SOL = 0;
    ledger();
    const conn = connection({});
    await reservePlatformSpend(conn, {
      kind: "xp_mint",
      lamports: 10_800,
      payers: [sponsor],
    });
    expect(conn.getBalance).not.toHaveBeenCalled();
  });

  it("reads each payer once, and reuses the balance for a short time", async () => {
    ledger();
    const conn = connection({ [sponsor.toBase58()]: FLOOR * 10 });
    const request = {
      kind: "credential" as const,
      lamports: 4_569_400,
      payers: [sponsor, sponsor],
    };
    await reservePlatformSpend(conn, request);
    await reservePlatformSpend(conn, request);
    expect(conn.getBalance).toHaveBeenCalledTimes(1);
  });

  it("refuses when the balance can't be read", async () => {
    ledger();
    expect(
      await refusal(
        reservePlatformSpend(connection({}), {
          kind: "xp_account_fund",
          lamports: 2_337_880,
          payers: [sponsor],
        })
      )
    ).toBe("unavailable");
    expect(reserveCalls()).toHaveLength(0);
    // Not a cap or floor event, so the operators are not paged for it.
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("refuses on a ledger error", async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: "boom" } });
    expect(
      await refusal(
        reservePlatformSpend(connection({ [sponsor.toBase58()]: FLOOR * 10 }), {
          kind: "finalize",
          lamports: 110_000,
          payers: [sponsor],
        })
      )
    ).toBe("unavailable");
  });

  it("refuses when the ledger throws", async () => {
    h.rpc.mockRejectedValue(new Error("fetch failed"));
    expect(
      await refusal(
        reservePlatformSpend(connection({ [sponsor.toBase58()]: FLOOR * 10 }), {
          kind: "finalize",
          lamports: 110_000,
          payers: [sponsor],
        })
      )
    ).toBe("unavailable");
  });

  it("refuses a malformed ledger row", async () => {
    h.rpc.mockResolvedValue({ data: [{ allowed: "yes" }], error: null });
    expect(
      await refusal(
        reservePlatformSpend(connection({ [sponsor.toBase58()]: FLOOR * 10 }), {
          kind: "finalize",
          lamports: 110_000,
          payers: [sponsor],
        })
      )
    ).toBe("unavailable");
  });

  it("refuses an amount that is not a number", async () => {
    ledger();
    expect(
      await refusal(
        reservePlatformSpend(connection({ [sponsor.toBase58()]: FLOOR * 10 }), {
          kind: "finalize",
          lamports: Number.NaN,
          payers: [sponsor],
        })
      )
    ).toBe("unavailable");
    expect(reserveCalls()).toHaveLength(0);
  });
});

describe("releasePlatformSpend", () => {
  it("returns the hold on the day it was booked", async () => {
    const totals = ledger();
    const hold = await reservePlatformSpend(
      connection({ [sponsor.toBase58()]: FLOOR * 10 }),
      { kind: "xp_account_fund", lamports: 2_337_880, payers: [sponsor] }
    );
    await releasePlatformSpend(hold);
    expect(totals.get("xp_account_fund")).toBe(0);
    expect(h.rpc).toHaveBeenLastCalledWith("release_platform_spend", {
      p_kind: "xp_account_fund",
      p_spend_day: "2026-12-01",
      p_lamports: 2_337_880,
    });
  });

  it("never throws", async () => {
    h.rpc.mockRejectedValue(new Error("fetch failed"));
    await expect(
      releasePlatformSpend({
        kind: "xp_mint",
        spendDay: "2026-12-01",
        lamports: 10_800,
      })
    ).resolves.toBeUndefined();
    expect(h.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: "PLATFORM_SPEND_002" })
    );
  });
});
