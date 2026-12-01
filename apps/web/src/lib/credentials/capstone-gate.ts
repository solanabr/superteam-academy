import "server-only";

import { getLabConnection } from "@/lib/solana/lab-server";
import { parseWalletAddress } from "@/lib/solana/linked-wallet";
import { isDevnetFailClosed } from "@/lib/solana/network";
import { labRecordHash } from "@/lib/deploy/lab-binding";
import { readProgramAuthority } from "@/lib/solana/verify-program-deploy";
import type { createAdminClient } from "@/lib/supabase/admin";
import { CAPSTONE_CREDENTIAL, isCapstoneCourse } from "./capstone-identity";

type AdminClient = ReturnType<typeof createAdminClient>;

// The capstone identity itself lives in `./capstone-identity` — a
// non-`server-only` module, so the lesson client can render the AI hard-off
// (#867) from the SAME constant instead of a forked string. Re-exported here so
// every existing `@/lib/credentials/capstone-gate` importer is unchanged; this
// file remains the home of the gate's database logic.
export {
  CAPSTONE_CREDENTIAL,
  isCapstoneCourse,
  isCapstoneLesson,
} from "./capstone-identity";

// ---------------------------------------------------------------------------
// LX-E2 — Capstone-gated credential (owner decision O-2)
// ---------------------------------------------------------------------------
//
// The "Zero to Deployed" spine terminates in ONE graded, follow-along deploy:
// the learner ships the reference vault to devnet under their own upgrade
// authority. That deploy is the artifact the capstone credential attests, so
// the credential for the capstone course is withheld until both hold:
//
//   1. a `deployed_programs` row exists for the capstone deploy lesson, and the
//      program's claim for that lesson names this learner. The table has NO
//      client INSERT/UPDATE RLS policy
//      (20260726121000_lockdown_deployed_programs_rls); its only write path is
//      `/api/deploy/save`, which records the program a lab key deployed through
//      `record_lab_deploy` (20261201120000_lab_key_bindings).
//   2. at check time that program is live and executable on devnet, and its
//      upgrade authority is the learner's linked wallet
//      (`profiles.wallet_address`) or a lab key bound to this learner.
//
// A row alone does not open the gate: the row says which program to read, and
// the chain says whose it is. A lab key and a program each count for one
// account (`lib/deploy/lab-binding`). The program is read through the lab's
// server connection, after the same devnet genesis check the save route makes.
//
// Identity is an app-side constant for launch (see `./capstone-identity`); a
// content-schema flag comes later. Those values MUST match what the deploy
// panel writes to `deployed_programs`:
//   - courseId       = the page-level course `_id`   (courseInfo._id)
//   - deployLessonId = the lesson hosting the `deployed-program-card` block
//                      (ctx.lesson._id)
// Both are asserted against the committed content bundle in the accompanying
// test, so a content rename cannot silently break the gate (which would then
// deny every legitimate capstone credential).
//
// GRANDFATHERING: this gate never revokes. All three credential paths short-
// circuit on an already-issued credential (on-chain `credential_asset` / an
// existing `certificates` row) BEFORE reaching the gate, so pre-gate devnet
// certificates minted without a recorded deploy stay valid and are never
// re-evaluated.

export type CapstoneGateResult =
  // The course is not the capstone — the deploy gate does not apply; issue as usual.
  | { status: "not_capstone" }
  // Capstone course AND the recorded deploy's upgrade authority is the
  // learner's linked wallet or a lab key bound to the learner — the credential
  // may issue.
  | { status: "allowed" }
  // Capstone course but no such deploy: no row, a program claimed by another
  // account, or a program whose upgrade authority is neither the linked wallet
  // nor a lab key bound to the learner — withhold (fail-closed).
  | { status: "deploy_required" }
  // Capstone course but the deploy could not be checked: a database or RPC
  // read failed, or the lab RPC is not on devnet — withhold (fail-closed).
  | { status: "indeterminate" };

/**
 * Decide whether a course credential may be issued to `userId`.
 *
 * Fail-closed by construction: a non-capstone course always returns
 * `not_capstone`; the capstone course returns `allowed` ONLY when the
 * `deployed_programs` row for the capstone deploy lesson names a program that
 * the learner holds the claim for and that is, right now, live on devnet with
 * the learner's linked wallet or a lab key bound to the learner as its upgrade
 * authority. Every read that fails returns `indeterminate` (never
 * `allowed`), so a database or RPC error can never open the gate — callers
 * defer/deny on both `deploy_required` and `indeterminate`.
 */
export async function checkCapstoneCredentialGate(
  adminClient: AdminClient,
  userId: string,
  courseId: string
): Promise<CapstoneGateResult> {
  if (!isCapstoneCourse(courseId)) return { status: "not_capstone" };

  const { data, error } = await adminClient
    .from("deployed_programs")
    .select("program_id")
    .eq("user_id", userId)
    .eq("course_id", CAPSTONE_CREDENTIAL.courseId)
    .eq("lesson_id", CAPSTONE_CREDENTIAL.deployLessonId)
    .limit(1)
    .maybeSingle();

  if (error) return { status: "indeterminate" };
  if (!data) return { status: "deploy_required" };
  const programId = parseWalletAddress(data.program_id);
  if (!programId) return { status: "deploy_required" };

  // The program counts for one account in this lesson: its claim must name
  // this learner.
  const { data: claim, error: claimError } = await adminClient
    .from("deployed_program_claims")
    .select("user_id")
    .eq("program_hash", labRecordHash(data.program_id))
    .eq("course_id", CAPSTONE_CREDENTIAL.courseId)
    .eq("lesson_id", CAPSTONE_CREDENTIAL.deployLessonId)
    .maybeSingle();
  if (claimError) return { status: "indeterminate" };
  if (claim?.user_id !== userId) return { status: "deploy_required" };

  // The keys the deploy may belong to: the learner's linked wallet and the lab
  // keys bound to this user id. Both are read for this user id and never taken
  // from a request.
  const { data: profile, error: profileError } = await adminClient
    .from("profiles")
    .select("wallet_address")
    .eq("id", userId)
    .maybeSingle();
  if (profileError) return { status: "indeterminate" };
  const linkedWallet = parseWalletAddress(profile?.wallet_address);

  const { data: keys, error: keysError } = await adminClient
    .from("lab_key_bindings")
    .select("key_hash")
    .eq("user_id", userId);
  if (keysError) return { status: "indeterminate" };
  const boundKeys = new Set((keys ?? []).map((key) => key.key_hash));
  if (!linkedWallet && boundKeys.size === 0) {
    return { status: "deploy_required" };
  }

  try {
    // The lab connection, never the Academy one: the program is on devnet,
    // and the Academy RPC can be on another chain. Anything but devnet's
    // genesis hash is refused before the program is read.
    const connection = getLabConnection();
    if (!(await isDevnetFailClosed(() => connection.getGenesisHash()))) {
      return { status: "indeterminate" };
    }
    const read = await readProgramAuthority(connection, programId);
    if (!read.ok) return { status: "deploy_required" };
    const owned =
      (linkedWallet !== null && read.authority.equals(linkedWallet)) ||
      boundKeys.has(labRecordHash(read.authority.toBase58()));
    return owned ? { status: "allowed" } : { status: "deploy_required" };
  } catch {
    // The genesis hash or the program could not be read. Not an answer.
    return { status: "indeterminate" };
  }
}
