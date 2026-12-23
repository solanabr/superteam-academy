import type { PublicKey } from "@solana/web3.js";
import type { SpendAction } from "./ledger";

/**
 * The spend kinds, the refusal error and the cost math of the platform spend
 * caps (./budget). Pure, so tests and callers load it without the ledger.
 */

/** What a daily cap applies to. Kept to the `platform_spend_budget` check. */
export type BudgetKind =
  | "enroll_sponsor"
  | "xp_account_fund"
  | "complete_lesson"
  | "finalize"
  | "credential"
  | "achievement"
  | "xp_mint"
  | "metadata_upload";

/**
 * The budget kind of each ledger action. `null` means the action is not
 * learner-triggered spend: the learner sends a refund, and admin writes are
 * gated by `requireAdmin` and paid by the authority.
 */
export const BUDGET_KIND_FOR_ACTION: Record<SpendAction, BudgetKind | null> = {
  enroll_sponsor: "enroll_sponsor",
  enroll_sponsor_reenroll: "enroll_sponsor",
  enroll_refund: null,
  complete_lesson: "complete_lesson",
  finalize: "finalize",
  credential: "credential",
  achievement: "achievement",
  xp_mint: "xp_mint",
  xp_account_fund: "xp_account_fund",
  admin_course_write: null,
  admin_achievement_write: null,
};

/** Why an action was refused. */
export type SpendRefusal = "cap" | "floor" | "unavailable";

/** The action was refused before it signed. Nothing was spent. */
export class PlatformSpendRefusedError extends Error {
  constructor(
    readonly kind: BudgetKind,
    readonly reason: SpendRefusal
  ) {
    super(`platform spend refused: ${kind} (${reason})`);
    this.name = "PlatformSpendRefusedError";
  }
}

/** A booked hold. Pass it back unchanged to {@link releasePlatformSpend}. */
export interface SpendHold {
  kind: BudgetKind;
  /** America/Sao_Paulo day the hold was booked on, `YYYY-MM-DD`. */
  spendDay: string;
  lamports: number;
}

export interface SpendRequest {
  kind: BudgetKind;
  /** Fee plus the upper bound on rent, in lamports. */
  lamports: number;
  /** Every platform wallet that pays in this action. Held to the floor. */
  payers: PublicKey[];
}

const LAMPORTS_PER_SIGNATURE = 5_000;

/** Rent-exempt minimum of an account with `bytes` of data. */
export function rentExemptLamports(bytes: number): number {
  // (128 bytes of account overhead + data) × 3,480 lamports per byte-year × 2 years.
  return (128 + bytes) * 6_960;
}

/** Enrollment PDA, `ENROLLMENT_SIZE` in the program. */
export const ENROLLMENT_RENT_LAMPORTS = rentExemptLamports(159);
/** Achievement receipt PDA, `ACHIEVEMENT_RECEIPT_SIZE` in the program. */
export const ACHIEVEMENT_RECEIPT_RENT_LAMPORTS = rentExemptLamports(49);
/**
 * A Token-2022 XP token account is 174 bytes today (the base account, its type
 * byte, ImmutableOwner and NonTransferableAccount). Booked at 200.
 */
export const XP_TOKEN_ACCOUNT_RENT_LAMPORTS = rentExemptLamports(200);
/**
 * A Metaplex Core asset the program mints: a name of 32 bytes or less, a URI,
 * PermanentFreezeDelegate and a few short attributes. Booked at 512 bytes.
 */
export const CORE_ASSET_RENT_LAMPORTS = rentExemptLamports(512);
/** Upper bound on one Irys upload of credential metadata (about 1 KB). */
export const METADATA_UPLOAD_LAMPORTS = 100_000;

/**
 * The fee of a transaction with `signatures` signatures and a compute-unit
 * limit of `units` at a price of `microLamports` per unit.
 */
export function txFeeLamports(
  signatures: number,
  units: number,
  microLamports: number
): number {
  return (
    signatures * LAMPORTS_PER_SIGNATURE +
    Math.ceil((units * microLamports) / 1_000_000)
  );
}
