import "server-only";
import { createHash } from "node:crypto";

/**
 * Lab key bindings and program claims (`20261201120000_lab_key_bindings.sql`).
 * A lab key counts for one account, and a program counts for one account in a
 * lesson. Both tables key on a hash, so a deleted account keeps them without
 * the address.
 */

/**
 * The key of a binding or a claim: the SHA-256, in hex, of the base58 address
 * as written. `record_lab_deploy` computes the same value in SQL.
 */
export function labRecordHash(base58: string): string {
  return createHash("sha256").update(base58, "utf8").digest("hex");
}

/** What `record_lab_deploy` did. */
export type LabDeployOutcome =
  | "saved"
  | "key_bound_elsewhere"
  | "program_claimed_elsewhere";

export function isLabDeployOutcome(value: unknown): value is LabDeployOutcome {
  return (
    value === "saved" ||
    value === "key_bound_elsewhere" ||
    value === "program_claimed_elsewhere"
  );
}
