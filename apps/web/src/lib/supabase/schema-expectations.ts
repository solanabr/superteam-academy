import type { SupabaseClient } from "@supabase/supabase-js";
import { logError } from "@/lib/logging";

// ============================================================================
// Schema-expectation health check (#731, option 2)
//
// Vercel auto-deploys from `main` the instant a migration-bearing PR merges, but
// migrations are applied by hand afterwards. In that window production runs code
// against schema that does not exist yet — the exact gap that (via #720/#727)
// took the AI tutor down and silently zeroed every learner's streak.
//
// This module lists the DB objects THIS release depends on and probes prod for
// them cheaply, so the merge→apply gap surfaces at deploy time (hit
// /api/health/schema) instead of at the first user request.
//
// ── HOW PROBING STAYS CHEAP AND SIDE-EFFECT-FREE ──
//   * table  → `select * limit 1`      — a missing table errors (PGRST205 /
//              42P01); RLS just filters rows, it never errors on existence.
//   * column → `select <col> limit 1`  — a missing column errors (42703).
//   * rpc    → call with inert args via the ANON server client. That client
//              lacks EXECUTE on the service_role-only functions we probe, so a
//              PRESENT function returns permission-denied (42501) WITHOUT running
//              its body, and a MISSING one returns "not found in schema cache"
//              (PGRST202). We therefore never execute a function's body.
//
// ── MIGRATION AUTHORS: EXTEND THIS LIST ──
// When a migration adds an object the shipping code will read on the hot path,
// add an entry below naming the object AND the migration file that creates it.
// Existence-only: this cannot detect a STALE function body (CREATE OR REPLACE
// keeps the object present), so it catches "never applied", not "applied an old
// version". Keep entries to objects a fresh deploy genuinely cannot run without.
// ============================================================================

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

export type SchemaExpectation =
  | { kind: "table"; table: string; migration: string; description: string }
  | {
      kind: "column";
      table: string;
      column: string;
      migration: string;
      description: string;
    }
  | {
      kind: "rpc";
      rpc: string;
      args: Record<string, unknown>;
      migration: string;
      description: string;
    };

export const SCHEMA_EXPECTATIONS: readonly SchemaExpectation[] = [
  {
    kind: "column",
    table: "public_profiles",
    column: "display_name",
    migration: "20260805120000_teacher_display_name_and_verified.sql",
    description:
      "teacher display name (#997) — read by every course page and public profile; its absence 400s both",
  },
  {
    kind: "column",
    table: "public_profiles",
    column: "verified",
    migration: "20260805120000_teacher_display_name_and_verified.sql",
    description:
      "verified-teacher badge (#997) — read alongside display_name; same 400 on absence",
  },
  {
    kind: "column",
    table: "public_profiles",
    column: "verified_kind",
    migration: "20260910120000_verified_kind.sql",
    description:
      "verified badge KIND (#1234) — selected by the same course-page and public-profile reads as display_name/verified, so its absence 400s both",
  },
  {
    kind: "column",
    table: "public_profiles",
    column: "x_username",
    migration: "20261110120000_profiles_x_username.sql",
    description:
      "verified author X handle — selected by the same course-page and public-profile reads as display_name/verified, so its absence 400s both",
  },
  {
    kind: "column",
    table: "user_xp",
    column: "streak_freezes",
    migration: "20260726190000_streak_forgiveness.sql",
    description:
      "streak-freeze inventory column (#727) — its absence 400s the streak read",
  },
  {
    kind: "table",
    table: "streak_freezes_used",
    migration: "20260726190000_streak_forgiveness.sql",
    description: "consumed-freeze log (#727) — drives calendar snowflakes",
  },
  {
    kind: "rpc",
    // Writes if it ever runs, so the args are inert as well: a hard cap of 0
    // makes the body raise before it touches the ledger.
    rpc: "reserve_ai_spend",
    args: {
      p_user_id: NIL_UUID,
      p_ip: "",
      p_full_micro_usd: 0,
      p_degraded_micro_usd: 0,
      p_account_soft: 0,
      p_account_hard: 0,
      p_ip_soft: 0,
      p_ip_hard: 0,
      p_global_soft: 0,
      p_global_hard: 0,
      p_newcomer_soft: 0,
      p_newcomer_hard: 0,
    },
    migration: "20261108120000_ai_spend_newcomer_pool.sql",
    description:
      "AI-tutor spend hold before every model call — reserveAiSpend fails closed, so a missing fn denies every AI tutor turn",
  },
  {
    kind: "rpc",
    // A zero hold settled to zero, not billed: moves nothing and counts nothing.
    rpc: "settle_ai_spend",
    args: {
      p_user_id: NIL_UUID,
      p_ip: "",
      p_spend_day: "1970-01-01",
      p_low_trust: false,
      p_reserved_micro_usd: 0,
      p_actual_micro_usd: 0,
      p_billed: false,
    },
    migration: "20261108120000_ai_spend_newcomer_pool.sql",
    description:
      "AI-tutor spend settle after every model call — without it every hold stays at its worst case and the caps fill early",
  },
  {
    kind: "column",
    table: "email_subscriptions",
    column: "reminder_opt_in",
    migration: "20260731120000_reminder_consent.sql",
    description:
      "reminder consent flag (#869) — its absence 400s the settings email panel",
  },
  {
    kind: "column",
    table: "email_subscriptions",
    column: "reminder_unsubscribe_token",
    migration: "20260731150000_kind_scoped_unsubscribe.sql",
    description:
      "kind-scoped unsubscribe secret (#896) — its absence means reminder links still carry the MARKETING token, so one token revokes either consent",
  },
  {
    kind: "rpc",
    // ⚠️ SIDE-EFFECTFUL IF EVER CALLABLE. Unlike the other probes, this
    // function's body WRITES: it claims (and thereby consumes) today's reminder
    // slot for every learner it returns. The probe is safe ONLY because
    // claim_due_session_reminders is REVOKEd from anon/authenticated and this
    // check runs on the ANON client — PostgREST answers 42501 without executing
    // the body. NEVER grant this function to anon or authenticated: doing so
    // turns every health check into a silent "already sent" for the planners of
    // whatever weekday is hardcoded below.
    rpc: "claim_due_session_reminders",
    args: { p_weekday: "mon" },
    // Attribution = the LAST migration to define this function (#869 created it,
    // #896 re-scoped its token, recurring_lesson_plan made it gate on `days[]`,
    // #1129 made it skip deleted accounts).
    // A health-check failure should point at the definition to re-apply.
    migration: "20261105121000_email_recipients_skip_deleted.sql",
    description:
      "session-plan reminder claim (#869) — a missing fn silently sends nothing",
  },
  {
    kind: "rpc",
    // ⚠️ SIDE-EFFECTFUL IF EVER CALLABLE, same as the probe above — and safe for
    // the same reason (REVOKEd from anon/authenticated, so PostgREST answers
    // 42501 without executing the body). Belt AND braces here: the args below
    // ask for learners inactive for ~274 years, so even a body that somehow ran
    // would claim zero rows and consume nobody's cap window.
    rpc: "claim_due_reengagement",
    args: { p_kind: "reengagement_7d", p_inactive_days: 100000 },
    migration: "20261105121000_email_recipients_skip_deleted.sql",
    description:
      "re-engagement claim + frequency cap (#899) — a missing fn silently sends nothing",
  },
  {
    kind: "rpc",
    // ⚠️ DESTRUCTIVE IF EVER CALLABLE. Safe here for the same reason as the two
    // probes above: REVOKEd from anon/authenticated, so PostgREST answers 42501
    // without running the body. The nil id matches no profile either way.
    rpc: "delete_account_data",
    args: { p_user_id: NIL_UUID },
    migration: "20261105130000_delete_account_data.sql",
    description:
      "account deletion policy — a missing fn fails every deletion request",
  },
  {
    kind: "rpc",
    // REVOKEd from anon/authenticated like the probes above, so PostgREST answers
    // 42501 without running the body.
    rpc: "purge_ai_spend_ip_rows",
    args: { p_keep_days: 36500 },
    migration: "20261105130000_delete_account_data.sql",
    description:
      "retention purge for AI spend IP rows — a missing fn fails the account-retention cron",
  },
  {
    kind: "rpc",
    rpc: "list_deleted_account_avatar_owners",
    args: { p_limit: 1 },
    migration: "20261105130000_delete_account_data.sql",
    description:
      "avatar sweep for deleted accounts — a missing fn fails the account-retention cron",
  },
  {
    kind: "rpc",
    // ⚠️ SIDE-EFFECTFUL IF EVER CALLABLE (it upserts the (user, lesson) row and
    // bumps a tier counter) — safe here for the same reason as the two probes
    // above: REVOKEd from PUBLIC/anon/authenticated, so the ANON client gets
    // 42501 and the body never runs. Belt AND braces: every tier max below is
    // 0, so a body that somehow ran would fall straight through to the
    // 'exhausted' branch, which increments nothing and (deliberately) does not
    // even touch updated_at.
    rpc: "spend_assist_ladder_turn",
    args: {
      p_user_id: NIL_UUID,
      p_lesson_id: "",
      p_free_max: 0,
      p_metered_max: 0,
      p_socratic_max: 0,
    },
    migration: "20260730120000_assist_ladder.sql",
    description:
      "AI assist ladder spend (#864) — spendAssistTurn fails CLOSED on any RPC error, so a missing fn denies EVERY AI tutor turn while /api/health/schema still returns 200 (the #945 class of prod-down)",
  },
  {
    kind: "rpc",
    // Read-only (LANGUAGE sql STABLE), REVOKEd from anon → 42501, body never
    // runs; blank args would return NULL even if it did.
    rpc: "find_user_by_oauth_identity",
    args: { p_provider: "", p_subject: "" },
    migration: "20260818120000_find_user_by_oauth_identity.sql",
    description:
      "OAuth-subject account lookup (#1055) — /api/auth/dynamic degrades to email-only matching without it, so a wallet-first account's Google recovery path silently stops working",
  },
  {
    kind: "rpc",
    // Read-only (LANGUAGE sql STABLE) — no side effect even if it ran, which it
    // does not (REVOKEd from anon, same as above).
    rpc: "get_challenge_assist_state",
    args: { p_user_id: NIL_UUID, p_lesson_id: "" },
    migration: "20260730120000_assist_ladder.sql",
    description:
      "assist-pane rehydration (#864) — the same migration DROPs the old signature, so a stale prod has NEITHER version and the pane loads with empty counts",
  },
  {
    kind: "column",
    table: "challenge_assists",
    column: "chat_log",
    migration: "20260730120000_assist_ladder.sql",
    description:
      "persisted AI Partner chat log — folded into the ladder migration because 20260715160000_ai_partner_chat_log.sql was never applied to prod (#708 ledger); its absence silently drops every learner's chat history",
  },
  {
    kind: "rpc",
    // ⚠️ SIDE-EFFECTFUL IF EVER CALLABLE (advances/resets a Leitner box) — safe
    // for the usual reason (REVOKEd from anon → 42501, body never runs), and
    // the item key below matches no row, so a body that ran would return zero
    // rows and mutate nothing.
    rpc: "record_review_result",
    args: { p_user_id: NIL_UUID, p_item_key: "", p_passed: false },
    migration: "20260726140000_review_items_spaced_repetition.sql",
    description:
      "spaced-repetition grading (#569) — /api/review/grade rethrows the RPC error, so a missing fn 500s every review submission",
  },
  {
    kind: "table",
    table: "referral_seasons",
    migration: "20260818150000_referral_program.sql",
    description:
      "referral season windows — their absence blanks the referrals leaderboard tab",
  },
  {
    kind: "column",
    table: "profiles",
    column: "referral_code",
    migration: "20260818150000_referral_program.sql",
    description: "shareable referral code — its absence 400s /api/referrals/me",
  },
  {
    kind: "rpc",
    // ⚠️ SIDE-EFFECTFUL IF EVER CALLABLE (writes referred_by + mints a signup
    // point) — safe for the usual reason (REVOKEd from anon/authenticated →
    // 42501, body never runs). Belt AND braces: the nil-UUID referred account
    // matches no profile, so a body that somehow ran returns 'invalidAccount'
    // before any write.
    rpc: "claim_referral",
    args: { p_referred_id: NIL_UUID, p_code: "" },
    migration: "20260818150000_referral_program.sql",
    description:
      "referral claim (signup point) — a missing fn silently drops every captured referral",
  },
  {
    kind: "rpc",
    // ⚠️ SIDE-EFFECTFUL IF EVER CALLABLE (mints a completion point) — safe for
    // the usual reason (service_role-only → 42501). Belt AND braces: nil-UUID
    // user has no referrer, so a body that ran would return false without
    // inserting.
    rpc: "record_referral_course_completion",
    args: { p_user_id: NIL_UUID, p_course_id: "" },
    migration: "20260818150000_referral_program.sql",
    description:
      "referral completion point — a missing fn silently under-counts every season score",
  },
  {
    kind: "rpc",
    rpc: "get_own_referral_totals",
    args: {
      p_user_id: NIL_UUID,
      p_season_starts_at: null,
      p_season_ends_at: null,
    },
    migration: "20261108130000_referral_score_after_lesson.sql",
    description:
      "a referrer's own season points and signups — a missing fn 500s /api/referrals/me",
  },
  {
    kind: "rpc",
    rpc: "moderate_soft_delete_thread",
    args: { p_thread_id: NIL_UUID, p_flag_id: NIL_UUID, p_actor_id: NIL_UUID },
    migration: "20260820160000_moderation_actions.sql",
    description:
      "moderator thread removal (#1131) — the Remove button's hot path; a missing fn 500s every thread removal",
  },
  {
    kind: "rpc",
    rpc: "moderate_soft_delete_answer",
    args: { p_answer_id: NIL_UUID, p_flag_id: NIL_UUID, p_actor_id: NIL_UUID },
    migration: "20260820160000_moderation_actions.sql",
    description:
      "moderator answer removal (#1131) — the Remove button's hot path for answer flags; a missing fn 500s it",
  },
  {
    kind: "rpc",
    rpc: "moderate_lock_thread",
    args: { p_thread_id: NIL_UUID, p_flag_id: NIL_UUID, p_actor_id: NIL_UUID },
    migration: "20260820160000_moderation_actions.sql",
    description:
      "moderator thread lock (#1131) — the Lock button's hot path; a missing fn 500s it",
  },
  {
    kind: "rpc",
    rpc: "moderate_resolve_flag",
    args: { p_flag_id: NIL_UUID, p_dismiss: false, p_actor_id: NIL_UUID },
    migration: "20260820160000_moderation_actions.sql",
    description:
      "moderator resolve/dismiss (#1131) — the Resolve and Dismiss buttons' hot path; a missing fn 500s both",
  },
  {
    kind: "table",
    table: "platform_spend",
    migration: "20261021120000_platform_spend_ledger.sql",
    description:
      "platform spend ledger — the sponsor route reserves its once-per slot here and fails closed (503) without it",
  },
  {
    kind: "rpc",
    rpc: "claim_platform_alert",
    args: { p_key: "schema-probe", p_min_interval_seconds: 0 },
    migration: "20261021120000_platform_spend_ledger.sql",
    description:
      "balance snapshot and low-balance alert throttle — the cron skips both without it",
  },
  {
    kind: "column",
    table: "platform_spend",
    column: "token_mint",
    migration: "20261108140000_xp_account_funding_slot.sql",
    description:
      "XP token account funding slot — a missing XP token account is not funded without it, so new wallets can't complete a lesson",
  },
  {
    kind: "rpc",
    rpc: "reserve_platform_spend",
    args: { p_kind: "schema_probe", p_lamports: 0, p_cap_lamports: 1 },
    migration: "20261201120000_platform_spend_budget.sql",
    description:
      "daily cap per platform-paid SOL action — every sponsored, signed or uploaded action refuses without it",
  },
  {
    kind: "table",
    table: "events",
    migration: "20261112120000_events.sql",
    description:
      "event and workshop badges — Admin > Events and code redemption 500 without it",
  },
  {
    kind: "table",
    table: "public_event_badges",
    migration: "20261112120000_events.sql",
    description:
      "attended-events list on profiles — the Events section stays empty without it",
  },
  {
    kind: "rpc",
    // Writes if it ever runs, so the args are inert: the nil user has no
    // profile, and the binding's foreign key raises before anything is kept.
    rpc: "record_lab_deploy",
    args: {
      p_user_id: NIL_UUID,
      p_course_id: "",
      p_lesson_id: "",
      p_program_id: "",
      p_lab_key: "",
    },
    migration: "20261201120000_lab_key_bindings.sql",
    description:
      "in-lesson deploy save — /api/deploy/save 500s without it, so no lab deploy is recorded",
  },
  {
    kind: "table",
    table: "lab_key_bindings",
    migration: "20261201120000_lab_key_bindings.sql",
    description:
      "lab keys bound to accounts — the capstone credential gate reads it",
  },
  {
    kind: "table",
    table: "deployed_program_claims",
    migration: "20261201120000_lab_key_bindings.sql",
    description:
      "one account per program in a lesson — the capstone credential gate reads it",
  },
];

// PostgREST "not found in schema cache" + Postgres undefined-object SQLSTATEs.
// Anything NOT in this set (permission denied 42501, a validation error, or no
// error at all) proves the object EXISTS — it is only the "missing" signal.
const MISSING_CODES = new Set([
  "PGRST202", // rpc: function not found in schema cache
  "PGRST205", // table: relation not found in schema cache
  "42P01", // undefined_table
  "42703", // undefined_column
  "42883", // undefined_function
]);

interface ProbeError {
  code?: string;
  message?: string;
}

function isMissing(error: ProbeError | null): boolean {
  if (!error) return false;
  if (error.code && MISSING_CODES.has(error.code)) return true;
  return /does not exist|could not find|schema cache/i.test(
    error.message ?? ""
  );
}

export function describeObject(exp: SchemaExpectation): string {
  switch (exp.kind) {
    case "table":
      return `table ${exp.table}`;
    case "column":
      return `column ${exp.table}.${exp.column}`;
    case "rpc":
      return `function ${exp.rpc}`;
  }
}

async function probe(
  client: SupabaseClient,
  exp: SchemaExpectation
): Promise<ProbeError | null> {
  if (exp.kind === "rpc") {
    const { error } = await client.rpc(exp.rpc, exp.args);
    return error;
  }
  const columns = exp.kind === "column" ? exp.column : "*";
  const { error } = await client.from(exp.table).select(columns).limit(1);
  return error;
}

export interface MissingObject {
  object: string;
  migration: string;
  description: string;
  detail: string;
}

export interface SchemaCheckResult {
  ok: boolean;
  checked: number;
  missing: MissingObject[];
}

/**
 * Probe every release-critical object. Pass the ANON server client (see the
 * side-effect note above). Returns which objects are missing and the migration
 * that creates each; also logs each miss with a structured errorId so a bad
 * deploy is visible in logs even if nothing reads the JSON response.
 */
export async function checkSchemaExpectations(
  client: SupabaseClient
): Promise<SchemaCheckResult> {
  const missing: MissingObject[] = [];

  for (const exp of SCHEMA_EXPECTATIONS) {
    const error = await probe(client, exp);
    if (!isMissing(error)) continue;

    const object = describeObject(exp);
    missing.push({
      object,
      migration: exp.migration,
      description: exp.description,
      detail: error?.message ?? "not found",
    });
    logError({
      errorId: "schema-expectation.missing",
      error: new Error(
        `Missing ${object} — expected by migration ${exp.migration}`
      ),
      context: { object, migration: exp.migration, code: error?.code },
    });
  }

  return {
    ok: missing.length === 0,
    checked: SCHEMA_EXPECTATIONS.length,
    missing,
  };
}
