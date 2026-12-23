-- Migration: platform_spend_budget
-- A daily lamport cap per spend kind for every platform-paid SOL action, on the
-- model of the AI tutor spend ledger (20261108120000_ai_spend_newcomer_pool.sql).
--
-- One row per (spend_kind, America/Sao_Paulo day) holds the lamports reserved
-- that day. reserve_platform_spend runs before the action signs: it locks the
-- day's row and books the action's worst-case cost, or denies when that cost
-- does not fit under the cap. release_platform_spend returns a hold when the
-- action provably cost nothing (the node refused the transaction, or it was
-- never sent). A hold that is never released stays booked at its worst case,
-- so the total errs high.
--
-- The kinds and the caps are parameters, so they stay in env config
-- (lib/env.server) and change without a migration. The table holds no personal
-- data: no user id, wallet or IP.
--
-- Service-role only: RLS on with no policies, plus explicit REVOKEs.
-- Idempotent: IF NOT EXISTS, CREATE OR REPLACE.

BEGIN;

CREATE TABLE IF NOT EXISTS public.platform_spend_budget (
  spend_kind    TEXT        NOT NULL,
  spend_day     DATE        NOT NULL,
  lamports      BIGINT      NOT NULL DEFAULT 0,
  request_count INTEGER     NOT NULL DEFAULT 0,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (spend_kind, spend_day),
  CONSTRAINT platform_spend_budget_kind_check
    CHECK (spend_kind ~ '^[a-z][a-z_]{0,39}$'),
  CONSTRAINT platform_spend_budget_amounts_check
    CHECK (lamports >= 0 AND request_count >= 0)
);

ALTER TABLE public.platform_spend_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.platform_spend_budget FROM PUBLIC, anon, authenticated;

-- Returns whether the hold was booked and the day it was booked on.
-- release_platform_spend takes the day back. Invalid input raises, and the
-- caller treats an error as a denial.
CREATE OR REPLACE FUNCTION public.reserve_platform_spend(
  p_kind         TEXT,
  p_lamports     BIGINT,
  p_cap_lamports BIGINT
) RETURNS TABLE (
  allowed      BOOLEAN,
  reserved_day DATE
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_day   DATE := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_total BIGINT;
BEGIN
  IF num_nulls(p_kind, p_lamports, p_cap_lamports) > 0
     OR p_kind !~ '^[a-z][a-z_]{0,39}$'
     OR p_lamports < 0
     OR p_cap_lamports <= 0 THEN
    RAISE EXCEPTION 'reserve_platform_spend: kind must be a snake_case name, the amount non-negative and the cap above zero'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  INSERT INTO public.platform_spend_budget (spend_kind, spend_day)
  VALUES (p_kind, v_day)
  ON CONFLICT (spend_kind, spend_day) DO NOTHING;

  SELECT b.lamports INTO v_total FROM public.platform_spend_budget b
   WHERE b.spend_kind = p_kind AND b.spend_day = v_day
   FOR UPDATE;

  -- A row removed between the insert and the lock leaves the total NULL. Deny
  -- rather than skip the cap.
  IF v_total IS NULL OR v_total + p_lamports > p_cap_lamports THEN
    RETURN QUERY SELECT false, v_day;
    RETURN;
  END IF;

  UPDATE public.platform_spend_budget b
     SET lamports = b.lamports + p_lamports,
         request_count = b.request_count + 1,
         updated_at = now()
   WHERE b.spend_kind = p_kind AND b.spend_day = v_day;

  RETURN QUERY SELECT true, v_day;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_platform_spend(TEXT, BIGINT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_platform_spend(TEXT, BIGINT, BIGINT) TO service_role;

-- Returns a hold booked by reserve_platform_spend on p_spend_day. No total goes
-- below zero.
CREATE OR REPLACE FUNCTION public.release_platform_spend(
  p_kind      TEXT,
  p_spend_day DATE,
  p_lamports  BIGINT
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF num_nulls(p_kind, p_spend_day, p_lamports) > 0 OR p_lamports < 0 THEN
    RAISE EXCEPTION 'release_platform_spend: arguments must be set and the amount non-negative'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  UPDATE public.platform_spend_budget b
     SET lamports = GREATEST(b.lamports - p_lamports, 0),
         request_count = GREATEST(b.request_count - 1, 0),
         updated_at = now()
   WHERE b.spend_kind = p_kind AND b.spend_day = p_spend_day;
END;
$$;

REVOKE ALL ON FUNCTION public.release_platform_spend(TEXT, DATE, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_platform_spend(TEXT, DATE, BIGINT) TO service_role;

COMMIT;

-- Rollback (manual):
--   DROP FUNCTION IF EXISTS public.release_platform_spend(TEXT, DATE, BIGINT);
--   DROP FUNCTION IF EXISTS public.reserve_platform_spend(TEXT, BIGINT, BIGINT);
--   DROP TABLE IF EXISTS public.platform_spend_budget;
