// The platform spend cap RPCs in pglite, on the real schema (every migration
// in order).
//
// What has to hold:
//   1. A hold is booked only when it fits under the cap; at the cap the call
//      denies and books nothing.
//   2. Each spend kind has its own total.
//   3. A release returns the hold on the day it was booked, never below zero.
//   4. Bad input raises instead of booking.
//   5. service_role only; the migration is idempotent.
//
// pglite runs one connection, so reservations run back to back. Row locks
// between real concurrent sessions are not exercised; what this proves is
// that each reservation sees every earlier one.
//
// @vitest-environment node
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildFullLineage, readMigration } from "./helpers/full-lineage";

const MIGRATION = "20261201120000_platform_spend_budget.sql";

let db: PGlite;

async function reserve(
  kind: string,
  lamports: number,
  cap: number
): Promise<{ allowed: boolean; day: string }> {
  const { rows } = await db.query<{
    allowed: boolean;
    reserved_day: Date | string;
  }>(`SELECT * FROM public.reserve_platform_spend($1, $2, $3)`, [
    kind,
    lamports,
    cap,
  ]);
  const row = rows[0]!;
  return {
    allowed: row.allowed,
    day:
      row.reserved_day instanceof Date
        ? row.reserved_day.toISOString().slice(0, 10)
        : String(row.reserved_day),
  };
}

async function total(
  kind: string
): Promise<{ lamports: number; requests: number }> {
  const { rows } = await db.query<{
    lamports: string | number;
    request_count: number;
  }>(
    `SELECT lamports, request_count FROM public.platform_spend_budget
      WHERE spend_kind = $1
        AND spend_day = (now() AT TIME ZONE 'America/Sao_Paulo')::date`,
    [kind]
  );
  if (!rows[0]) return { lamports: 0, requests: 0 };
  return {
    lamports: Number(rows[0].lamports),
    requests: Number(rows[0].request_count),
  };
}

beforeAll(async () => {
  db = await buildFullLineage();
}, 120_000);

afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  await db.exec("RESET ROLE; TRUNCATE public.platform_spend_budget;");
});

describe("reserve_platform_spend", () => {
  it("books holds until the next one would pass the cap", async () => {
    expect((await reserve("enroll_sponsor", 400, 1_000)).allowed).toBe(true);
    expect((await reserve("enroll_sponsor", 600, 1_000)).allowed).toBe(true);
    // Exactly at the cap is allowed; one lamport over is not.
    expect((await reserve("enroll_sponsor", 1, 1_000)).allowed).toBe(false);
    expect(await total("enroll_sponsor")).toEqual({
      lamports: 1_000,
      requests: 2,
    });
  });

  it("books nothing for a denied hold", async () => {
    expect((await reserve("achievement", 2_000, 1_000)).allowed).toBe(false);
    expect(await total("achievement")).toEqual({ lamports: 0, requests: 0 });
  });

  it("keeps a separate total per kind", async () => {
    await reserve("credential", 900, 1_000);
    expect((await reserve("credential", 200, 1_000)).allowed).toBe(false);
    expect((await reserve("xp_mint", 200, 1_000)).allowed).toBe(true);
  });

  it("applies the cap passed on each call", async () => {
    await reserve("finalize", 900, 1_000);
    expect((await reserve("finalize", 200, 1_000)).allowed).toBe(false);
    // A raised cap takes effect at once, without a migration.
    expect((await reserve("finalize", 200, 2_000)).allowed).toBe(true);
  });

  it("returns the America/Sao_Paulo day", async () => {
    const { rows } = await db.query<{ day: Date | string }>(
      `SELECT (now() AT TIME ZONE 'America/Sao_Paulo')::date AS day`
    );
    const today =
      rows[0]!.day instanceof Date
        ? rows[0]!.day.toISOString().slice(0, 10)
        : String(rows[0]!.day);
    expect((await reserve("xp_mint", 1, 10)).day).toBe(today);
  });

  for (const [label, kind, lamports, cap] of [
    ["a null kind", null, 1, 10],
    ["a kind that is not snake_case", "Enroll-Sponsor", 1, 10],
    ["a negative amount", "xp_mint", -1, 10],
    ["a zero cap", "xp_mint", 1, 0],
    ["a null cap", "xp_mint", 1, null],
  ] as const) {
    it(`raises on ${label} and books nothing`, async () => {
      await expect(
        db.query(`SELECT * FROM public.reserve_platform_spend($1, $2, $3)`, [
          kind,
          lamports,
          cap,
        ])
      ).rejects.toThrow(/reserve_platform_spend/);
      const { rows } = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.platform_spend_budget`
      );
      expect(rows[0]?.n).toBe(0);
    });
  }
});

describe("release_platform_spend", () => {
  it("returns a hold on the day it was booked", async () => {
    const { day } = await reserve("xp_account_fund", 700, 1_000);
    await db.query(`SELECT public.release_platform_spend($1, $2::date, $3)`, [
      "xp_account_fund",
      day,
      700,
    ]);
    expect(await total("xp_account_fund")).toEqual({
      lamports: 0,
      requests: 0,
    });
    // The room is back.
    expect((await reserve("xp_account_fund", 1_000, 1_000)).allowed).toBe(true);
  });

  it("never goes below zero", async () => {
    const { day } = await reserve("complete_lesson", 100, 1_000);
    await db.query(`SELECT public.release_platform_spend($1, $2::date, $3)`, [
      "complete_lesson",
      day,
      500,
    ]);
    expect(await total("complete_lesson")).toEqual({
      lamports: 0,
      requests: 0,
    });
  });

  it("raises on a negative amount", async () => {
    await expect(
      db.query(`SELECT public.release_platform_spend($1, current_date, $2)`, [
        "xp_mint",
        -1,
      ])
    ).rejects.toThrow(/release_platform_spend/);
  });
});

describe("grants and shape", () => {
  const FNS = [
    "public.reserve_platform_spend(text, bigint, bigint)",
    "public.release_platform_spend(text, date, bigint)",
  ];

  it("runs as SECURITY DEFINER with an empty search_path", async () => {
    for (const fn of FNS) {
      const { rows } = await db.query<{
        prosecdef: boolean;
        proconfig: string[] | null;
      }>(
        `SELECT prosecdef, proconfig FROM pg_proc WHERE oid = $1::regprocedure`,
        [fn]
      );
      expect(rows[0]?.prosecdef, fn).toBe(true);
      expect(rows[0]?.proconfig, fn).toContain('search_path=""');
    }
  });

  it("is callable by service_role only", async () => {
    for (const fn of FNS) {
      for (const [role, allowed] of [
        ["anon", false],
        ["authenticated", false],
        ["service_role", true],
      ] as const) {
        const { rows } = await db.query<{ ok: boolean }>(
          `SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`,
          [role, fn]
        );
        expect(rows[0]?.ok, `${role} on ${fn}`).toBe(allowed);
      }
    }
  });

  it("keeps the table away from client roles", async () => {
    for (const role of ["anon", "authenticated"]) {
      const { rows } = await db.query<{ ok: boolean }>(
        `SELECT has_table_privilege($1, 'public.platform_spend_budget', 'SELECT') AS ok`,
        [role]
      );
      expect(rows[0]?.ok, role).toBe(false);
    }
    const { rows } = await db.query<{ rls: boolean }>(
      `SELECT relrowsecurity AS rls FROM pg_class WHERE oid = 'public.platform_spend_budget'::regclass`
    );
    expect(rows[0]?.rls).toBe(true);
  });

  it("re-applies cleanly", async () => {
    await expect(db.exec(readMigration(MIGRATION))).resolves.toBeDefined();
  });
});
