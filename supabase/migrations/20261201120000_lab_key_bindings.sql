-- Lab key bindings and program claims.
--
-- In the in-lesson lab, a learner's browser lab key deploys the program and
-- stays its upgrade authority. With these tables one lab key counts for one
-- account, and one program counts for one account in a lesson.
--
--   lab_key_bindings         One row per lab key, keyed on the SHA-256 of its
--                            base58 address. The first save binds the key to
--                            the account; a save by another account is refused.
--   deployed_program_claims  One row per (program, course, lesson), keyed on the
--                            SHA-256 of the program id. The primary key refuses
--                            the same program for a second account.
--   record_lab_deploy()      Binds the key, claims the program and upserts the
--                            deployed_programs row in one transaction. Returns
--                            'saved', 'key_bound_elsewhere' or
--                            'program_claimed_elsewhere'. service_role only.
--
-- Account deletion sets user_id to NULL and keeps the hash, so a deleted
-- account frees neither its key nor its program (delete_account_data below).
-- A wallet merge moves both to the target (merge_wallet_shell_account below).
-- Both function bodies are their latest versions (20261110120000 and
-- 20261112130000) plus the lines marked for these tables.
--
-- Backfill: each existing deployed_programs row claims its program. Where two
-- accounts hold the same program in a lesson, the earliest deploy keeps it.
--
-- Idempotent: IF NOT EXISTS, ON CONFLICT DO NOTHING, CREATE OR REPLACE. One
-- transaction: the tables, the function and both replaced bodies land together.

BEGIN;

CREATE TABLE IF NOT EXISTS public.lab_key_bindings (
  key_hash TEXT PRIMARY KEY CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  user_id  UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  bound_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lab_key_bindings_user_id
  ON public.lab_key_bindings(user_id);
ALTER TABLE public.lab_key_bindings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.lab_key_bindings FROM anon, authenticated;

CREATE TABLE IF NOT EXISTS public.deployed_program_claims (
  program_hash TEXT NOT NULL CHECK (program_hash ~ '^[0-9a-f]{64}$'),
  course_id    TEXT NOT NULL,
  lesson_id    TEXT NOT NULL,
  user_id      UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  claimed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (program_hash, course_id, lesson_id)
);
CREATE INDEX IF NOT EXISTS idx_deployed_program_claims_user_id
  ON public.deployed_program_claims(user_id);
ALTER TABLE public.deployed_program_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.deployed_program_claims FROM anon, authenticated;

INSERT INTO public.deployed_program_claims (program_hash, course_id, lesson_id, user_id, claimed_at)
SELECT DISTINCT ON (hashed.program_hash, d.course_id, d.lesson_id)
       hashed.program_hash, d.course_id, d.lesson_id, d.user_id,
       COALESCE(d.deployed_at, now())
FROM public.deployed_programs d
CROSS JOIN LATERAL (
  SELECT encode(sha256(convert_to(d.program_id, 'UTF8')), 'hex') AS program_hash
) hashed
ORDER BY hashed.program_hash, d.course_id, d.lesson_id, d.deployed_at NULLS LAST, d.id
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION public.record_lab_deploy(
  p_user_id    UUID,
  p_course_id  TEXT,
  p_lesson_id  TEXT,
  p_program_id TEXT,
  p_lab_key    TEXT
) RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_key_hash     TEXT := encode(sha256(convert_to(p_lab_key, 'UTF8')), 'hex');
  v_program_hash TEXT := encode(sha256(convert_to(p_program_id, 'UTF8')), 'hex');
  v_owner        UUID;
BEGIN
  INSERT INTO public.lab_key_bindings (key_hash, user_id)
  VALUES (v_key_hash, p_user_id)
  ON CONFLICT (key_hash) DO NOTHING;
  SELECT b.user_id INTO v_owner
  FROM public.lab_key_bindings b WHERE b.key_hash = v_key_hash FOR UPDATE;
  IF v_owner IS DISTINCT FROM p_user_id THEN
    RETURN 'key_bound_elsewhere';
  END IF;

  INSERT INTO public.deployed_program_claims (program_hash, course_id, lesson_id, user_id)
  VALUES (v_program_hash, p_course_id, p_lesson_id, p_user_id)
  ON CONFLICT (program_hash, course_id, lesson_id) DO NOTHING;
  SELECT c.user_id INTO v_owner
  FROM public.deployed_program_claims c
  WHERE c.program_hash = v_program_hash
    AND c.course_id = p_course_id
    AND c.lesson_id = p_lesson_id
  FOR UPDATE;
  IF v_owner IS DISTINCT FROM p_user_id THEN
    RETURN 'program_claimed_elsewhere';
  END IF;

  INSERT INTO public.deployed_programs (user_id, course_id, lesson_id, program_id, network, deployed_at)
  VALUES (p_user_id, p_course_id, p_lesson_id, p_program_id, 'devnet', now())
  ON CONFLICT (user_id, course_id, lesson_id) DO UPDATE SET
    program_id = EXCLUDED.program_id,
    network = EXCLUDED.network,
    deployed_at = EXCLUDED.deployed_at;
  RETURN 'saved';
END;
$$;

REVOKE EXECUTE ON FUNCTION
  public.record_lab_deploy(UUID, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.record_lab_deploy(UUID, TEXT, TEXT, TEXT, TEXT)
  TO service_role;

-- ── delete_account_data: 20261110120000's body plus the two lab lines ────────
CREATE OR REPLACE FUNCTION public.delete_account_data(p_user_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now        TIMESTAMPTZ := now();
  v_wallets    TEXT[];
  v_email      TEXT;
  v_username   TEXT;
  v_deleted_at TIMESTAMPTZ;
  v_candidate  TEXT;
  v_auth_table TEXT;
BEGIN
  -- The profile write locks accept only service_role. set_config rather than SET
  -- ROLE, which a SECURITY DEFINER function may not run; reverts at transaction end.
  PERFORM pg_catalog.set_config(
    'request.jwt.claims', '{"role":"service_role"}', true
  );

  SELECT p.username, p.deleted_at INTO v_username, v_deleted_at
  FROM public.profiles p WHERE p.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'delete_account_data: profile not found'
      USING ERRCODE = 'no_data_found';
  END IF;

  SELECT u.email::text INTO v_email FROM auth.users u WHERE u.id = p_user_id;

  -- Every wallet this account held, including what an account deleted before this
  -- function existed still shows only in its auth row or spend history. GoTrue
  -- lowercases emails, so a placeholder can't give back a base58 wallet: the real
  -- case is in user_metadata, written at sign-up. The user can edit metadata too, so
  -- it counts only when it matches the placeholder the server assigned. A wallet a
  -- different live account holds now is theirs, as with a merged shell.
  SELECT COALESCE(array_agg(DISTINCT held.wallet), ARRAY[]::text[])
    INTO v_wallets
  FROM (
    SELECT p.wallet_address AS wallet FROM public.profiles p WHERE p.id = p_user_id
    UNION ALL
    SELECT e.wallet_address FROM public.enrollments e WHERE e.user_id = p_user_id
    UNION ALL
    SELECT s.wallet FROM public.platform_spend s
     WHERE s.user_id = p_user_id AND s.wallet NOT LIKE 'deleted:%'
    UNION ALL
    SELECT u.raw_user_meta_data ->> 'wallet_address' FROM auth.users u
     WHERE u.id = p_user_id
       AND lower(u.email::text) = lower(u.raw_user_meta_data ->> 'wallet_address')
                                  || '@wallet.superteam-lms.local'
  ) held
  WHERE held.wallet IS NOT NULL
    AND held.wallet <> ''
    AND NOT EXISTS (
      SELECT 1 FROM public.profiles other
      WHERE other.wallet_address = held.wallet AND other.id <> p_user_id
    );

  -- ── credential metadata: before the profile, while certificates still link it ──
  UPDATE public.nft_metadata m
  SET data = jsonb_set(
    m.data,
    '{attributes}',
    (
      SELECT jsonb_agg(
        CASE WHEN attr.value ->> 'trait_type' = 'Recipient'
          THEN jsonb_build_object('trait_type', 'Recipient', 'value', 'Deleted user')
          ELSE attr.value
        END
        ORDER BY attr.ordinality
      )
      FROM jsonb_array_elements(m.data -> 'attributes') WITH ORDINALITY AS attr(value, ordinality)
    )
  )
  WHERE jsonb_typeof(m.data -> 'attributes') = 'array'
    AND (
      m.id IN (
        SELECT substring(c.metadata_uri FROM 'id=([0-9a-fA-F-]{36})')::uuid
        FROM public.certificates c
        WHERE c.user_id = p_user_id AND c.metadata_uri ~ 'id=[0-9a-fA-F-]{36}'
      )
      OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(m.data -> 'attributes') attr
        WHERE attr ->> 'trait_type' = 'Recipient'
          AND attr ->> 'value' = ANY(v_wallets)
      )
    );

  -- ── profiles ─────────────────────────────────────────────────────────────────
  -- A tombstone keeps the name it already has, so a re-run changes nothing.
  IF v_deleted_at IS NULL OR v_username NOT LIKE 'deleted-user-%' THEN
    v_username := NULL;
    FOR i IN 1..5 LOOP
      v_candidate := 'deleted-user-' || substr(md5(gen_random_uuid()::text), 1, 12);
      IF NOT EXISTS (SELECT 1 FROM public.profiles o WHERE o.username = v_candidate) THEN
        v_username := v_candidate;
        EXIT;
      END IF;
    END LOOP;
    IF v_username IS NULL THEN
      RAISE EXCEPTION 'delete_account_data: no free tombstone name';
    END IF;
  END IF;

  UPDATE public.profiles SET
    username = v_username,
    display_name = NULL,
    bio = NULL,
    avatar_url = NULL,
    social_links = NULL,
    wallet_address = NULL,
    wallet_kind = NULL,
    wallet_xp_synced_at = NULL,
    google_id = NULL,
    github_id = NULL,
    x_username = NULL,
    is_public = false,
    verified_kind = NULL,
    verified = false,
    segment = NULL,
    goal = NULL,
    daily_goal = NULL,
    prefs = '{}'::jsonb,
    referral_code = NULL,
    referred_by = NULL,
    deleted_at = COALESCE(deleted_at, v_now),
    deletion_requested_at = COALESCE(deletion_requested_at, v_now)
  WHERE id = p_user_id;

  -- ── mail: consent ends, an earlier opt-out keeps its date ──────────────────────
  UPDATE public.email_subscriptions es SET
    opt_in = false,
    reminder_opt_in = false,
    reminder_locale = NULL,
    unsubscribed_at = CASE WHEN es.opt_in THEN v_now ELSE es.unsubscribed_at END,
    reminder_unsubscribed_at = CASE WHEN es.reminder_opt_in THEN v_now ELSE es.reminder_unsubscribed_at END,
    updated_at = v_now
  WHERE es.user_id = p_user_id;

  -- ── delete ───────────────────────────────────────────────────────────────────
  DELETE FROM public.email_reminder_log WHERE user_id = p_user_id;
  DELETE FROM public.review_items WHERE user_id = p_user_id;
  DELETE FROM public.streak_freezes_used WHERE user_id = p_user_id;
  DELETE FROM public.thread_views WHERE user_id = p_user_id;
  DELETE FROM public.deployed_programs WHERE user_id = p_user_id;
  -- Lab key bindings and program claims keep their hashes with no account, so
  -- neither the key nor the program can count for another account later.
  UPDATE public.lab_key_bindings SET user_id = NULL WHERE user_id = p_user_id;
  UPDATE public.deployed_program_claims SET user_id = NULL WHERE user_id = p_user_id;
  DELETE FROM public.admin_users WHERE user_id = p_user_id;
  DELETE FROM public.ai_spend_ledger
    WHERE scope = 'account' AND scope_key = p_user_id::text;
  DELETE FROM public.rate_limits WHERE key LIKE '%:' || p_user_id::text;

  -- ── scrub ────────────────────────────────────────────────────────────────────
  UPDATE public.enrollments SET wallet_address = NULL WHERE user_id = p_user_id;

  UPDATE public.challenge_assists SET chat_log = '[]'::jsonb WHERE user_id = p_user_id;

  UPDATE public.flags SET details = NULL WHERE reporter_id = p_user_id;

  -- Nothing can be delivered to an account with no wallet. Resolving stops the
  -- drains re-claiming the row forever; the unique key on the row stays.
  UPDATE public.pending_onchain_actions SET
    payload = '{}'::jsonb,
    last_error = NULL,
    resolved_at = COALESCE(resolved_at, v_now)
  WHERE user_id = p_user_id;

  UPDATE public.siws_nonces SET wallet_address = NULL, ip_address = NULL
  WHERE wallet_address = ANY(v_wallets);

  -- Sponsored and XP token account funding rows must keep a key: a CHECK requires
  -- it and the once-per-wallet indexes are built on it. A one-way hash keeps the
  -- rule without keeping the wallet; lib/platform-spend/wallet-keys.ts computes the
  -- same value to find it.
  UPDATE public.platform_spend SET wallet = CASE
    WHEN action IN ('enroll_sponsor', 'enroll_sponsor_reenroll', 'xp_account_fund')
      THEN 'deleted:' || encode(sha256(convert_to(wallet, 'UTF8')), 'hex')
    ELSE NULL
  END
  WHERE wallet = ANY(v_wallets);

  -- ── auth ─────────────────────────────────────────────────────────────────────
  UPDATE auth.users SET
    email = 'deleted-' || p_user_id::text || '@wallet.superteam-lms.local',
    phone = NULL,
    encrypted_password = NULL,
    email_change = '',
    phone_change = '',
    confirmation_token = '',
    recovery_token = '',
    email_change_token_current = '',
    email_change_token_new = '',
    phone_change_token = '',
    reauthentication_token = '',
    raw_user_meta_data = '{}'::jsonb,
    raw_app_meta_data = '{}'::jsonb,
    last_sign_in_at = NULL,
    banned_until = v_now + interval '876600 hours',
    deleted_at = COALESCE(deleted_at, v_now),
    updated_at = v_now
  WHERE id = p_user_id;

  -- Every auth table keyed on the account, so one GoTrue adds later is covered. Only
  -- tables this role can delete from: a new one must not fail every deletion.
  FOR v_auth_table IN
    SELECT c.relname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = 'auth'
      AND c.relkind = 'r'
      AND c.relname <> 'users'
      AND a.attname = 'user_id'
      AND a.atttypid = 'uuid'::regtype
      AND NOT a.attisdropped
      AND has_table_privilege(c.oid, 'DELETE')
  LOOP
    EXECUTE format('DELETE FROM auth.%I WHERE user_id = $1', v_auth_table)
      USING p_user_id;
  END LOOP;

  DELETE FROM auth.refresh_tokens WHERE user_id = p_user_id::text;

  -- The person is the actor on their own events. Admin API rows have a nil actor and
  -- name them in traits, by id or by email.
  DELETE FROM auth.audit_log_entries a
  WHERE a.payload ->> 'actor_id' = p_user_id::text
     OR a.payload -> 'traits' ->> 'user_id' = p_user_id::text
     OR a.payload -> 'traits' ->> 'user_email' = v_email;
END;
$$;
REVOKE ALL ON FUNCTION public.delete_account_data(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_account_data(UUID) TO service_role;

-- ── merge_wallet_shell_account: 20261112130000's body plus the lab moves ─────
CREATE OR REPLACE FUNCTION public.merge_wallet_shell_account(
  p_target UUID,
  p_shell  UUID,
  p_wallet TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_target_profile public.profiles%ROWTYPE;
  v_shell_profile  public.profiles%ROWTYPE;
  v_shell_email    TEXT;
  v_shell_xp       public.user_xp%ROWTYPE;
  v_moved          JSONB := '{}'::jsonb;
  v_count          BIGINT;
  v_dup_xp         BIGINT := 0;
  v_cert           public.certificates%ROWTYPE;
  v_fk             RECORD;
  v_shell_referrer UUID;
BEGIN
  -- trg_enforce_profile_wallet_write only lets service_role touch
  -- wallet_address, checked as `current_user = 'service_role' OR
  -- request.jwt.claims->>'role' = 'service_role'`. Inside a SECURITY DEFINER
  -- function Postgres forbids `SET ROLE` outright (the 2026-08-13 manual
  -- merge ran it in a raw session, where it IS allowed), so satisfy the
  -- trigger's claims branch instead — the same channel PostgREST uses when
  -- the service-role client calls this RPC, made explicit so the function
  -- also works when invoked from a maintenance session as postgres.
  -- is_local => reverts at transaction end.
  PERFORM pg_catalog.set_config(
    'request.jwt.claims', '{"role":"service_role"}', true
  );

  IF p_target = p_shell THEN
    RAISE EXCEPTION 'merge refused: target and shell are the same account';
  END IF;
  IF p_wallet IS NULL OR btrim(p_wallet) = '' THEN
    RAISE EXCEPTION 'merge refused: empty wallet';
  END IF;

  -- Deterministic lock order so two concurrent merges cannot deadlock.
  PERFORM 1 FROM public.profiles WHERE id = LEAST(p_target, p_shell) FOR UPDATE;
  PERFORM 1 FROM public.profiles WHERE id = GREATEST(p_target, p_shell) FOR UPDATE;

  SELECT * INTO v_target_profile FROM public.profiles WHERE id = p_target;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'merge refused: target profile not found';
  END IF;
  SELECT * INTO v_shell_profile FROM public.profiles WHERE id = p_shell;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'merge refused: shell profile not found';
  END IF;

  -- The target must genuinely lack a wallet: this merge exists to give it one.
  IF v_target_profile.wallet_address IS NOT NULL THEN
    RAISE EXCEPTION 'merge refused: target already has a wallet';
  END IF;
  IF v_target_profile.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'merge refused: target is tombstoned';
  END IF;

  -- Shell-ness, re-proven here rather than trusted from the caller:
  -- the wallet is the one the JWT proved, the account was never anything but
  -- a wallet shell (synthetic email, no linked OAuth), and it is alive. A
  -- tombstoned shell was deleted by its owner — its data stays dead.
  IF v_shell_profile.wallet_address IS DISTINCT FROM p_wallet THEN
    RAISE EXCEPTION 'merge refused: shell wallet does not match';
  END IF;
  IF v_shell_profile.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'merge refused: shell is tombstoned';
  END IF;
  IF v_shell_profile.google_id IS NOT NULL OR v_shell_profile.github_id IS NOT NULL THEN
    RAISE EXCEPTION 'merge refused: shell has linked OAuth identities';
  END IF;
  SELECT u.email INTO v_shell_email FROM auth.users u WHERE u.id = p_shell;
  IF v_shell_email IS NULL
     OR v_shell_email NOT LIKE '%@wallet.superteam-lms.local' THEN
    RAISE EXCEPTION 'merge refused: shell email is not a synthetic wallet email';
  END IF;

  -- Shell ledger rows whose idempotency_key collides with a target row are
  -- the SAME award seen from both accounts (daily-quest keys are
  -- `<questId>:<period>`, identical for every user on the same day). They are
  -- dropped below rather than moved — and their amounts are subtracted from
  -- the XP fold here, so the ledger and the total stay consistent (decided
  -- explicitly, adversarial round 2: the award is real once, not twice).
  SELECT COALESCE(sum(s.amount), 0) INTO v_dup_xp
  FROM public.xp_transactions s
  WHERE s.user_id = p_shell
    AND s.idempotency_key IS NOT NULL
    AND EXISTS (SELECT 1 FROM public.xp_transactions x
                WHERE x.user_id = p_target
                  AND x.idempotency_key = s.idempotency_key);

  -- ── user_xp: the one aggregate. Sum totals (minus the duplicate awards
  -- above), recompute level with the app's formula (floor(sqrt(xp/100))),
  -- keep the better streak, cap freezes at the inventory bound the CHECK
  -- constraint enforces.
  SELECT * INTO v_shell_xp FROM public.user_xp WHERE user_id = p_shell;
  IF FOUND THEN
    UPDATE public.user_xp t SET
      total_xp           = GREATEST(0, t.total_xp + v_shell_xp.total_xp - v_dup_xp),
      level              = floor(sqrt(GREATEST(0, t.total_xp + v_shell_xp.total_xp - v_dup_xp) / 100.0))::int,
      current_streak     = GREATEST(t.current_streak, v_shell_xp.current_streak),
      longest_streak     = GREATEST(t.longest_streak, v_shell_xp.longest_streak),
      last_activity_date = GREATEST(t.last_activity_date, v_shell_xp.last_activity_date),
      streak_freezes     = LEAST(2, t.streak_freezes + v_shell_xp.streak_freezes)
    WHERE t.user_id = p_target;
    IF NOT FOUND THEN
      -- v_dup_xp is necessarily 0 here today (both ledger writers upsert
      -- user_xp in the same call), but that invariant is held by convention
      -- across two functions — subtracting is free insurance against a future
      -- writer breaking it.
      UPDATE public.user_xp SET
        user_id  = p_target,
        total_xp = GREATEST(0, total_xp - v_dup_xp),
        level    = floor(sqrt(GREATEST(0, total_xp - v_dup_xp) / 100.0))::int
      WHERE user_id = p_shell;
    ELSE
      DELETE FROM public.user_xp WHERE user_id = p_shell;
    END IF;
    v_moved := v_moved || jsonb_build_object('user_xp', 1, 'duplicate_xp_dropped', v_dup_xp);
  END IF;

  -- ── Keyed tables: move what does not collide, keep the target's row where
  -- it does, then drop the shell's leftovers. Keys mirror each table's
  -- UNIQUE/PK over user_id.
  -- enrollments and user_progress carry ON-CHAIN truth (tx_signature, the
  -- completed bit the program will refuse to re-set — LessonAlreadyCompleted),
  -- and the SHELL is precisely the account that had the wallet, so on a
  -- collision the shell's row is the on-chain one and the target's is the
  -- empty social-only one. Plain keep-target here would strand the learner:
  -- DB says incomplete, chain refuses to re-complete. So colliding target
  -- rows are backfilled from the shell's before the shell's are dropped.
  UPDATE public.enrollments t SET
    tx_signature   = COALESCE(t.tx_signature, s.tx_signature),
    wallet_address = COALESCE(t.wallet_address, s.wallet_address),
    completed_at   = COALESCE(t.completed_at, s.completed_at),
    enrolled_at    = LEAST(t.enrolled_at, s.enrolled_at)
  FROM public.enrollments s
  WHERE t.user_id = p_target AND s.user_id = p_shell
    AND t.course_id = s.course_id;
  UPDATE public.enrollments s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.enrollments x
                      WHERE x.user_id = p_target AND x.course_id = s.course_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('enrollments', v_count);
  DELETE FROM public.enrollments WHERE user_id = p_shell;

  UPDATE public.user_progress t SET
    completed    = COALESCE(t.completed, false) OR COALESCE(s.completed, false),
    completed_at = COALESCE(t.completed_at, s.completed_at),
    tx_signature = COALESCE(t.tx_signature, s.tx_signature),
    lesson_index = COALESCE(t.lesson_index, s.lesson_index)
  FROM public.user_progress s
  WHERE t.user_id = p_target AND s.user_id = p_shell
    AND t.lesson_id = s.lesson_id;
  UPDATE public.user_progress s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.user_progress x
                      WHERE x.user_id = p_target AND x.lesson_id = s.lesson_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('user_progress', v_count);
  DELETE FROM public.user_progress WHERE user_id = p_shell;

  -- user_achievements and certificates carry minted on-chain artifacts
  -- (asset_address, mint_address, tx_signature) — same structural asymmetry
  -- as enrollments: the shell's colliding row is the minted one. Backfill
  -- before dropping (adversarial round 2, R5).
  UPDATE public.user_achievements t SET
    tx_signature  = COALESCE(t.tx_signature, s.tx_signature),
    asset_address = COALESCE(t.asset_address, s.asset_address),
    unlocked_at   = LEAST(t.unlocked_at, s.unlocked_at)
  FROM public.user_achievements s
  WHERE t.user_id = p_target AND s.user_id = p_shell
    AND t.achievement_id = s.achievement_id;
  UPDATE public.user_achievements s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.user_achievements x
                      WHERE x.user_id = p_target AND x.achievement_id = s.achievement_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('user_achievements', v_count);
  DELETE FROM public.user_achievements WHERE user_id = p_shell;

  -- Certificates: idx_certificates_tx_signature_unique is GLOBAL (one row per
  -- signature, not per user), so copying the shell's signature while the
  -- shell's row still exists would collide mid-statement. Delete the shell's
  -- colliding rows FIRST, backfilling the target from each deleted row.
  -- credential_type follows the mint: a target row that never minted adopts
  -- the shell's type along with its mint (else 'core' regresses to the
  -- target's default 'legacy').
  FOR v_cert IN
    DELETE FROM public.certificates s
      WHERE s.user_id = p_shell
        AND EXISTS (SELECT 1 FROM public.certificates x
                    WHERE x.user_id = p_target AND x.course_id = s.course_id)
      RETURNING *
  LOOP
    UPDATE public.certificates t SET
      mint_address    = COALESCE(t.mint_address, v_cert.mint_address),
      metadata_uri    = COALESCE(t.metadata_uri, v_cert.metadata_uri),
      tx_signature    = COALESCE(t.tx_signature, v_cert.tx_signature),
      minted_at       = LEAST(t.minted_at, v_cert.minted_at),
      credential_type = CASE WHEN t.mint_address IS NULL AND v_cert.mint_address IS NOT NULL
                             THEN v_cert.credential_type ELSE t.credential_type END
    WHERE t.user_id = p_target AND t.course_id = v_cert.course_id;
  END LOOP;
  UPDATE public.certificates SET user_id = p_target WHERE user_id = p_shell;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('certificates', v_count);

  UPDATE public.streak_freezes_used s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.streak_freezes_used x
                      WHERE x.user_id = p_target AND x.frozen_date = s.frozen_date);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('streak_freezes_used', v_count);
  DELETE FROM public.streak_freezes_used WHERE user_id = p_shell;

  UPDATE public.pending_onchain_actions s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.pending_onchain_actions x
                      WHERE x.user_id = p_target
                        AND x.action_type = s.action_type
                        AND x.reference_id = s.reference_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('pending_onchain_actions', v_count);
  DELETE FROM public.pending_onchain_actions WHERE user_id = p_shell;

  UPDATE public.user_daily_quests s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.user_daily_quests x
                      WHERE x.user_id = p_target
                        AND x.quest_id = s.quest_id
                        AND x.period_start = s.period_start);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('user_daily_quests', v_count);
  DELETE FROM public.user_daily_quests WHERE user_id = p_shell;

  UPDATE public.deployed_programs s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.deployed_programs x
                      WHERE x.user_id = p_target
                        AND x.course_id = s.course_id
                        AND x.lesson_id = s.lesson_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('deployed_programs', v_count);
  DELETE FROM public.deployed_programs WHERE user_id = p_shell;

  -- Keyed on the hash alone, so a move can't collide with the target's own
  -- bindings or claims.
  UPDATE public.lab_key_bindings SET user_id = p_target WHERE user_id = p_shell;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('lab_key_bindings', v_count);

  UPDATE public.deployed_program_claims SET user_id = p_target WHERE user_id = p_shell;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('deployed_program_claims', v_count);

  UPDATE public.challenge_assists s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.challenge_assists x
                      WHERE x.user_id = p_target AND x.lesson_id = s.lesson_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('challenge_assists', v_count);
  DELETE FROM public.challenge_assists WHERE user_id = p_shell;

  UPDATE public.review_items s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.review_items x
                      WHERE x.user_id = p_target AND x.item_key = s.item_key);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('review_items', v_count);
  DELETE FROM public.review_items WHERE user_id = p_shell;

  UPDATE public.league_members s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.league_members x
                      WHERE x.user_id = p_target AND x.week_start = s.week_start);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('league_members', v_count);
  DELETE FROM public.league_members WHERE user_id = p_shell;

  UPDATE public.thread_views s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.thread_views x
                      WHERE x.user_id = p_target AND x.thread_id = s.thread_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('thread_views', v_count);
  DELETE FROM public.thread_views WHERE user_id = p_shell;

  UPDATE public.email_reminder_log s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.email_reminder_log x
                      WHERE x.user_id = p_target
                        AND x.kind = s.kind
                        AND x.sent_on = s.sent_on);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('email_reminder_log', v_count);
  DELETE FROM public.email_reminder_log WHERE user_id = p_shell;

  -- Votes carry two partial unique indexes (thread / answer), so the collision
  -- probe is per-target-kind.
  UPDATE public.votes s SET user_id = p_target
    WHERE s.user_id = p_shell AND s.thread_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.votes x
                      WHERE x.user_id = p_target AND x.thread_id = s.thread_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('thread_votes', v_count);
  UPDATE public.votes s SET user_id = p_target
    WHERE s.user_id = p_shell AND s.answer_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.votes x
                      WHERE x.user_id = p_target AND x.answer_id = s.answer_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('answer_votes', v_count);
  DELETE FROM public.votes WHERE user_id = p_shell;

  -- email_subscriptions is one row per user. A shell's consent was collected
  -- against an undeliverable synthetic address; it only moves when the target
  -- has no row at all, and the target's real consent always wins.
  UPDATE public.email_subscriptions s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.email_subscriptions x
                      WHERE x.user_id = p_target);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('email_subscriptions', v_count);
  DELETE FROM public.email_subscriptions WHERE user_id = p_shell;

  -- xp_transactions is keyed after all: idx_xp_transactions_idempotency is
  -- UNIQUE (user_id, idempotency_key), and daily-quest keys
  -- (`<questId>:<period>`) are identical across users — both accounts doing
  -- the same quest on the same day WILL collide (adversarial round 2, R4).
  -- The shell's duplicate is the same award already counted once; drop it
  -- (its amount was subtracted from the XP fold above).
  UPDATE public.xp_transactions s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND (s.idempotency_key IS NULL
           OR NOT EXISTS (SELECT 1 FROM public.xp_transactions x
                          WHERE x.user_id = p_target
                            AND x.idempotency_key = s.idempotency_key));
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('xp_transactions', v_count);
  DELETE FROM public.xp_transactions WHERE user_id = p_shell;

  -- ── Unkeyed on author: plain moves, nothing can collide.
  UPDATE public.threads SET author_id = p_target WHERE author_id = p_shell;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('threads', v_count);

  UPDATE public.answers SET author_id = p_target WHERE author_id = p_shell;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('answers', v_count);

  -- Flags carry the same partial per-kind uniques as votes
  -- (idx_flags_unique_thread / idx_flags_unique_answer) — keyed move per
  -- kind, keep the target's flag on a collision (adversarial round 2, R6).
  UPDATE public.flags s SET reporter_id = p_target
    WHERE s.reporter_id = p_shell AND s.thread_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.flags x
                      WHERE x.reporter_id = p_target AND x.thread_id = s.thread_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('thread_flags', v_count);
  UPDATE public.flags s SET reporter_id = p_target
    WHERE s.reporter_id = p_shell AND s.answer_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.flags x
                      WHERE x.reporter_id = p_target AND x.answer_id = s.answer_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('answer_flags', v_count);
  DELETE FROM public.flags WHERE reporter_id = p_shell;
  UPDATE public.flags SET resolved_by = p_target WHERE resolved_by = p_shell;

  -- ── Events (20261112120000). Both accounts may have redeemed the same
  -- event: keep the target's attendance, move the rest. The badge itself is
  -- in user_achievements, handled above.
  UPDATE public.event_attendances s SET user_id = p_target
    WHERE s.user_id = p_shell
      AND NOT EXISTS (SELECT 1 FROM public.event_attendances x
                      WHERE x.user_id = p_target AND x.event_id = s.event_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('event_attendances', v_count);
  DELETE FROM public.event_attendances WHERE user_id = p_shell;
  UPDATE public.events SET created_by = p_target WHERE created_by = p_shell;

  -- ── Tables added after 20260817180000 (see the migration header).
  UPDATE public.moderation_actions SET actor_id = p_target WHERE actor_id = p_shell;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('moderation_actions', v_count);

  UPDATE public.platform_spend SET user_id = p_target WHERE user_id = p_shell;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('platform_spend', v_count);

  -- Admin rights end with the account they were granted to.
  DELETE FROM public.admin_users WHERE user_id = p_shell;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('admin_users_dropped', v_count);

  -- Referrals. A referral between the two accounts becomes a self-referral
  -- (chk_referral_event_no_self, chk_profiles_no_self_referral).
  DELETE FROM public.referral_events
    WHERE (referrer_id = p_shell AND referred_id = p_target)
       OR (referrer_id = p_target AND referred_id = p_shell);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('self_referrals_dropped', v_count);
  UPDATE public.profiles SET referred_by = NULL
    WHERE id = p_target AND referred_by = p_shell;

  -- The shell's referral carries over only if the target could have claimed
  -- it too: claim_referral's 7-day window, measured from the target's
  -- created_at to the claim (the signup row's created_at). Carried rows follow
  -- the shell's lesson progress to the target. uq_referral_signup /
  -- uq_referral_course: the target's row wins. Everything else that names the
  -- shell as referred is dropped.
  SELECT s.referrer_id INTO v_shell_referrer
  FROM public.referral_events s
  WHERE s.referred_id = p_shell AND s.kind = 'signup'
    AND v_target_profile.created_at >= s.created_at - INTERVAL '7 days';
  IF v_shell_referrer IS NOT NULL THEN
    UPDATE public.referral_events s SET referred_id = p_target
      WHERE s.referred_id = p_shell AND s.kind = 'signup'
        AND NOT EXISTS (SELECT 1 FROM public.referral_events x
                        WHERE x.referred_id = p_target AND x.kind = 'signup');
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_moved := v_moved || jsonb_build_object('referred_signups', v_count);
    UPDATE public.referral_events s SET referred_id = p_target
      WHERE s.referred_id = p_shell AND s.kind = 'course_completion'
        AND NOT EXISTS (SELECT 1 FROM public.referral_events x
                        WHERE x.referred_id = p_target
                          AND x.kind = 'course_completion'
                          AND x.course_id = s.course_id);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_moved := v_moved || jsonb_build_object('referred_completions', v_count);
    UPDATE public.profiles SET referred_by = v_shell_referrer
      WHERE id = p_target AND referred_by IS NULL;
  END IF;
  DELETE FROM public.referral_events WHERE referred_id = p_shell;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('referred_dropped', v_count);

  -- The shell's own referrals are the person's. The target's referred_by is no
  -- longer the shell (cleared above), so this never makes it self-referred.
  UPDATE public.referral_events SET referrer_id = p_target WHERE referrer_id = p_shell;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('referrals_made', v_count);
  UPDATE public.profiles SET referred_by = p_target WHERE referred_by = p_shell;

  -- uq_profiles_referral_code: clear the shell's code before the target takes it.
  UPDATE public.profiles SET referral_code = NULL WHERE id = p_shell;
  UPDATE public.profiles SET referral_code = v_shell_profile.referral_code
    WHERE id = p_target AND referral_code IS NULL
      AND v_shell_profile.referral_code IS NOT NULL;

  -- ── The wallet itself. Shell first (wallet_address is UNIQUE), then target.
  UPDATE public.profiles SET wallet_address = NULL WHERE id = p_shell;
  UPDATE public.profiles SET wallet_address = p_wallet WHERE id = p_target;

  -- Tombstone the shell so no sign-in path can revive it: SIWS no longer
  -- resolves it (wallet nulled) and isAccountDeleted refuses the rest.
  UPDATE public.profiles SET deleted_at = now() WHERE id = p_shell;

  -- ── Fail-closed sweep: every PUBLIC-schema FK into profiles/auth.users
  -- must be clean of the shell. A table this function does not cover aborts
  -- the merge here and rolls everything back. Scoped to the app's own schema
  -- because the shell's auth.users row deliberately survives the merge, and
  -- GoTrue's own tables (auth.identities, auth.sessions, auth.mfa_factors,
  -- auth.one_time_tokens) all FK auth.users — sweeping them would abort every
  -- real merge (adversarial review F1; a shell ALWAYS has an auth.identities
  -- row from admin.createUser).
  FOR v_fk IN
    SELECT c.conrelid::regclass AS tbl, a.attname AS col
    FROM pg_constraint c
    JOIN pg_class rel ON rel.oid = c.conrelid
    JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    JOIN LATERAL unnest(c.conkey) AS k(attnum) ON true
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
    WHERE c.contype = 'f'
      AND c.confrelid IN ('public.profiles'::regclass, 'auth.users'::regclass)
      AND c.conrelid <> 'public.profiles'::regclass
      AND ns.nspname = 'public'
      AND a.atttypid = 'uuid'::regtype
  LOOP
    EXECUTE format('SELECT count(*) FROM %s WHERE %I = $1', v_fk.tbl, v_fk.col)
      INTO v_count USING p_shell;
    IF v_count > 0 THEN
      RAISE EXCEPTION
        'merge aborted: % row(s) still reference the shell via %.% — extend merge_wallet_shell_account',
        v_count, v_fk.tbl, v_fk.col;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'target', p_target,
    'shell', p_shell,
    'wallet', p_wallet,
    'moved', v_moved
  );
END;
$$;
REVOKE EXECUTE ON FUNCTION
  public.merge_wallet_shell_account(UUID, UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.merge_wallet_shell_account(UUID, UUID, TEXT)
  TO service_role;

COMMIT;
