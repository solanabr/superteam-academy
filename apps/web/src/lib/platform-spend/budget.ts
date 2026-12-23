import "server-only";

import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import type { Connection, PublicKey } from "@solana/web3.js";
import { createAdminClient } from "@/lib/supabase/admin";
import { serverEnv } from "@/lib/env.server";
import { logEvent } from "@/lib/logging";
import { notifyModeration } from "@/lib/community/moderation-notify";
import { spendCluster } from "@/lib/solana/sponsor";
import {
  PlatformSpendRefusedError,
  type BudgetKind,
  type SpendHold,
  type SpendRefusal,
  type SpendRequest,
} from "./spend-cost";

/**
 * Daily caps and a balance floor for platform-paid SOL actions, on the model of
 * the AI tutor spend ledger (lib/ai/spend-ledger.ts).
 *
 * Each action calls {@link reservePlatformSpend} before it signs. The call
 * refuses when a wallet that pays for the action holds less than
 * `PLATFORM_SPEND_FLOOR_SOL`, then books the action's cost against the daily
 * cap for its spend kind (`reserve_platform_spend`, one row per kind and
 * America/Sao_Paulo day). The cost is the transaction fee plus an upper bound
 * on the rent platform keys pay. {@link releasePlatformSpend} returns a hold
 * when the action provably cost nothing. A hold that is never released stays
 * booked, so the total errs high.
 *
 * The rate limits on each route bound one account or one IP. Accounts cost
 * nothing to create, so only this bounds the total.
 *
 * FAIL CLOSED: a balance read error, a ledger error or a malformed row refuse
 * the action. Callers turn {@link PlatformSpendRefusedError} into the same
 * degraded path as the platform freeze: a route answers 503, the webhook
 * cascade queues, and the queue drain defers without using a retry.
 *
 * The kinds, the refusal error and the cost math live in ./spend-cost.
 */

function capSol(kind: BudgetKind): number {
  switch (kind) {
    case "enroll_sponsor":
      return serverEnv.PLATFORM_SPEND_ENROLL_SPONSOR_DAILY_SOL;
    case "xp_account_fund":
      return serverEnv.PLATFORM_SPEND_XP_ACCOUNT_FUND_DAILY_SOL;
    case "complete_lesson":
      return serverEnv.PLATFORM_SPEND_COMPLETE_LESSON_DAILY_SOL;
    case "finalize":
      return serverEnv.PLATFORM_SPEND_FINALIZE_DAILY_SOL;
    case "credential":
      return serverEnv.PLATFORM_SPEND_CREDENTIAL_DAILY_SOL;
    case "achievement":
      return serverEnv.PLATFORM_SPEND_ACHIEVEMENT_DAILY_SOL;
    case "xp_mint":
      return serverEnv.PLATFORM_SPEND_XP_MINT_DAILY_SOL;
    case "metadata_upload":
      return serverEnv.PLATFORM_SPEND_METADATA_UPLOAD_DAILY_SOL;
  }
}

// ---------------------------------------------------------------------------
// Balance floor
// ---------------------------------------------------------------------------

/**
 * How long a wallet balance is reused. Short, so a top-up takes effect in
 * seconds, while one drain or cascade of sends reads each wallet once.
 */
const BALANCE_TTL_MS = 10_000;

const balances = new Map<string, { lamports: number; expiresAt: number }>();

async function balanceOf(
  connection: Pick<Connection, "getBalance">,
  pubkey: PublicKey
): Promise<number> {
  const key = pubkey.toBase58();
  const now = Date.now();
  const cached = balances.get(key);
  if (cached && now < cached.expiresAt) return cached.lamports;
  const lamports = await connection.getBalance(pubkey, "confirmed");
  balances.set(key, { lamports, expiresAt: now + BALANCE_TTL_MS });
  return lamports;
}

/** The first payer under the floor, or `null` when all of them are above it. */
async function payerUnderFloor(
  connection: Pick<Connection, "getBalance">,
  payers: PublicKey[]
): Promise<PublicKey | null> {
  const floor = Math.round(
    serverEnv.PLATFORM_SPEND_FLOOR_SOL * LAMPORTS_PER_SOL
  );
  if (floor <= 0) return null;
  const seen = new Set<string>();
  for (const payer of payers) {
    const key = payer.toBase58();
    if (seen.has(key)) continue;
    seen.add(key);
    if ((await balanceOf(connection, payer)) < floor) return payer;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Reserve and release
// ---------------------------------------------------------------------------

/** A refusal alert repeats at most this often per kind and reason. */
export const REFUSAL_ALERT_INTERVAL_S = 4 * 60 * 60;

/**
 * Log every refusal, and tell the operators at most once per
 * {@link REFUSAL_ALERT_INTERVAL_S} per kind and reason. Never throws.
 */
async function reportRefusal(
  kind: BudgetKind,
  reason: SpendRefusal,
  wallet: PublicKey | null
): Promise<void> {
  logEvent({
    event: "PLATFORM_SPEND_REFUSED",
    level: "error",
    context: { kind, reason },
  });
  if (reason === "unavailable") return;
  try {
    const cluster = spendCluster();
    const { data, error } = await createAdminClient().rpc(
      "claim_platform_alert",
      {
        p_key: `spend_refused:${cluster}:${kind}:${reason}`,
        p_min_interval_seconds: REFUSAL_ALERT_INTERVAL_S,
      }
    );
    if (error || data !== true) return;
    await notifyModeration(
      reason === "cap"
        ? `Daily cap reached for ${kind} on ${cluster}. These actions are refused until the next America/Sao_Paulo day. The cap is PLATFORM_SPEND_${kind.toUpperCase()}_DAILY_SOL.`
        : `A ${kind} action on ${cluster} was refused: a paying wallet holds less than PLATFORM_SPEND_FLOOR_SOL. Top it up: ${wallet?.toBase58() ?? "unknown"}`
    );
  } catch {
    // The log line above is the record.
  }
}

async function refuse(
  kind: BudgetKind,
  reason: SpendRefusal,
  wallet: PublicKey | null = null
): Promise<never> {
  await reportRefusal(kind, reason, wallet);
  throw new PlatformSpendRefusedError(kind, reason);
}

/**
 * Check the floor for every payer, then book `lamports` against today's cap
 * for `kind`. Call it before the action signs. Throws
 * {@link PlatformSpendRefusedError} when the action must not go ahead; any
 * error on the way refuses too.
 */
export async function reservePlatformSpend(
  connection: Pick<Connection, "getBalance">,
  request: SpendRequest
): Promise<SpendHold> {
  const { kind, payers } = request;
  const lamports = Math.ceil(request.lamports);
  if (!Number.isFinite(lamports) || lamports < 0) {
    return refuse(kind, "unavailable");
  }

  let underFloor: PublicKey | null;
  try {
    underFloor = await payerUnderFloor(connection, payers);
  } catch (err) {
    logEvent({
      event: "PLATFORM_SPEND_001",
      context: {
        kind,
        reason: err instanceof Error ? err.message : String(err),
      },
    });
    return refuse(kind, "unavailable");
  }
  if (underFloor) return refuse(kind, "floor", underFloor);

  try {
    const { data, error } = await createAdminClient().rpc(
      "reserve_platform_spend",
      {
        p_kind: kind,
        p_lamports: lamports,
        p_cap_lamports: Math.round(capSol(kind) * LAMPORTS_PER_SOL),
      }
    );
    const row = Array.isArray(data) ? data[0] : data;
    if (
      error ||
      !row ||
      typeof row.allowed !== "boolean" ||
      typeof row.reserved_day !== "string"
    ) {
      logEvent({
        event: "PLATFORM_SPEND_001",
        context: { kind, reason: error?.message ?? "malformed reserve row" },
      });
      return refuse(kind, "unavailable");
    }
    if (!row.allowed) return refuse(kind, "cap");
    return { kind, spendDay: row.reserved_day, lamports };
  } catch (err) {
    if (err instanceof PlatformSpendRefusedError) throw err;
    logEvent({
      event: "PLATFORM_SPEND_001",
      context: {
        kind,
        reason: err instanceof Error ? err.message : String(err),
      },
    });
    return refuse(kind, "unavailable");
  }
}

/**
 * Return a hold for an action that cost nothing: the node refused the
 * transaction, or it was never sent. Never throws. If it fails, the hold
 * stays booked.
 */
export async function releasePlatformSpend(hold: SpendHold): Promise<void> {
  try {
    const { error } = await createAdminClient().rpc("release_platform_spend", {
      p_kind: hold.kind,
      p_spend_day: hold.spendDay,
      p_lamports: hold.lamports,
    });
    if (error) throw new Error(error.message);
  } catch (err) {
    logEvent({
      event: "PLATFORM_SPEND_002",
      context: {
        kind: hold.kind,
        reason: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

/** Test seam: forget the cached balances. */
export function resetPlatformSpendStateForTests(): void {
  balances.clear();
}
