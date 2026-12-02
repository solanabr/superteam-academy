"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import {
  Robot,
  MagnifyingGlass,
  CaretDown,
  UsersThree,
} from "@phosphor-icons/react";
import { useAiPartner } from "@/lib/ai/use-ai-partner";
import type { PartnerMessage } from "@/lib/ai/use-ai-partner";
import {
  trackAssistResetUsed,
  trackSocraticModeEntered,
} from "@/lib/analytics/events";
import type { ChallengeEventContext } from "@/lib/analytics/events";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { AssistMeter } from "./assist-meter";
import { Composer } from "./composer";
import { MessageList } from "./message-list";

interface AiPartnerPaneProps {
  lessonSlug: string;
  courseSlug: string;
  getCode: () => string;
  getTestSummary: () => string;
  /** What the editor shows for the last failed build, or "" (see the hook). */
  getBuildOutput?: () => string;
  /**
   * Counts the clicks on the editor's "Explain this error". Each increase asks
   * the fixed question once. It is one ladder turn like any ask, and it does
   * not start when the lesson is complete, the turns are used up or a request
   * is in flight.
   */
  explainRequest?: number;
  /**
   * The lesson has an unanswered quiz, so the tutor is closed (LX-C1/F18) and
   * the pane is here only for "Explain this error". It shows the answer to
   * that question and nothing else: no question box, no other action and none
   * of the earlier chat.
   */
  answerOnly?: boolean;
  /** Told whether an AI action can start: false while a request is in flight
   * and when the turns are used up. */
  onAvailabilityChange?: (available: boolean) => void;
  onApply: (proposedCode: string) => void;
  /** When true (the lesson is already complete), every AI action is disabled —
   * the challenge is done, so no more hints / proposals / questions. */
  disabled?: boolean;
  /** True once the most recent run PASSED every test (LX-C9). Gates the opt-in
   * post-pass idiomatic-review button: it is offered only after a passing run,
   * never automatically and never pre-pass. Independent of `disabled` — a
   * post-pass review is valid (and most natural) once the challenge is solved. */
  solutionPassed?: boolean;
  /** True once the learner has run the tests at least once on this challenge.
   * Before that, the first AI action surfaces the attempt-gate nudge (#865) —
   * a soft "run the tests first" line, never a lock, and the requested action is
   * parked and replayed once the gate opens. After the first run the nudge never
   * appears. */
  hasRunTests?: boolean;
  /** True once at least one test run on this challenge FAILED. Gates the
   * secondary "Show me a change" action (#947): a concrete diff is offered only
   * once the learner has a failure in front of them, never as the opening move.
   * Sticky for the visit — a later passing run does not retract it. */
  hasFailedRun?: boolean;
  /** The attempt-gate nudge surfaced (analytics; deduped upstream). */
  onNudgeShown?: () => void;
  /** Content-id context for the ladder analytics events (#864) — Socratic
   * entry + reset-used. Optional: without it the events simply don't fire. */
  eventCtx?: ChallengeEventContext;
  className?: string;
}

export function AiPartnerPane({
  lessonSlug,
  courseSlug,
  getCode,
  getTestSummary,
  getBuildOutput,
  explainRequest = 0,
  answerOnly = false,
  onAvailabilityChange,
  onApply,
  disabled = false,
  solutionPassed = false,
  hasRunTests = false,
  hasFailedRun = false,
  onNudgeShown,
  eventCtx,
  className,
}: AiPartnerPaneProps) {
  const t = useTranslations("aiPartner");
  const tLesson = useTranslations("lesson");
  const format = useFormatter();
  const [open, setOpen] = useState(true);

  // Attempt-gate nudge (#865, replaces the #770 hard think-first lock): AI
  // actions are always ENABLED, but the first use before any test run surfaces
  // a soft nudge instead of executing. "shown" holds the requested action until
  // the learner runs the tests, at which point it is replayed. There is no
  // override affordance — the gate is one line and the only way past it is a
  // run — so the state never advances past "shown".
  const [nudgeState, setNudgeState] = useState<"idle" | "shown">("idle");
  const pendingActionRef = useRef<(() => void) | null>(null);
  const nudgeEligible = !disabled && !hasRunTests;
  const nudgeVisible = nudgeEligible && nudgeState === "shown";

  /** Route an AI action through the attempt gate: pre-first-run it is held and
   *  the nudge shown; otherwise it executes immediately. */
  const guardAction = useCallback(
    (action: () => void) => {
      if (nudgeEligible) {
        pendingActionRef.current = action;
        if (nudgeState !== "shown") {
          setNudgeState("shown");
          onNudgeShown?.();
        }
        return;
      }
      action();
    },
    [nudgeEligible, nudgeState, onNudgeShown]
  );

  // A question typed before the first run is parked above (the composer has
  // already cleared its textarea by then) — replay it the moment the gate
  // opens, so pressing Enter pre-run never silently discards the learner's
  // text. The ref is cleared first so a re-render can't double-fire.
  useEffect(() => {
    if (hasRunTests && pendingActionRef.current) {
      const parked = pendingActionRef.current;
      pendingActionRef.current = null;
      parked();
    }
  }, [hasRunTests]);

  const {
    messages,
    counts,
    tier,
    budgetExhausted,
    spendCapped,
    resetState,
    resetAvailableAt,
    loading,
    error,
    errorKind,
    ask,
    explainError,
    explanation,
    proposeFix,
    review,
    requestReset,
    verifyCheck,
  } = useAiPartner({
    lessonSlug,
    courseSlug,
    getCode,
    getTestSummary,
    getBuildOutput,
  });

  // A pane that is gone holds nothing back: without the cleanup, one unmounted
  // during a request would leave the editor's button disabled.
  useEffect(() => {
    onAvailabilityChange?.(!loading && !budgetExhausted);
    return () => onAvailabilityChange?.(true);
  }, [loading, budgetExhausted, onAvailabilityChange]);

  // "Explain this error" (the button is in the editor's Output tab). It needs
  // no attempt gate: there is a failed build, so the code has run. The ref
  // makes each click ask once, whatever else re-runs this effect.
  const rootRef = useRef<HTMLDivElement>(null);
  const explainHandledRef = useRef(0);
  const explainQuestion = t("explainError.message");
  useEffect(() => {
    if (explainRequest <= explainHandledRef.current) return;
    explainHandledRef.current = explainRequest;
    if (disabled || budgetExhausted || loading) return;
    setOpen(true);
    void explainError(explainQuestion);
  }, [
    explainRequest,
    disabled,
    budgetExhausted,
    loading,
    explainError,
    explainQuestion,
  ]);

  // The button is in another panel, and this pane can be out of view: bring
  // it in when a request starts and again when the answer is there.
  useEffect(() => {
    if (explainRequest === 0) return;
    rootRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [explainRequest, explanation]);

  // The free-text ask (#944) goes through the attempt gate: pre-first-run the
  // question is held (captured here) and the nudge shown, then replayed
  // unchanged once the learner runs the tests. It spends a ladder turn like any
  // other AI action — the composer disables itself at exhaustion.
  const askGuarded = useCallback(
    (message: string) => guardAction(() => void ask(message)),
    [guardAction, ask]
  );

  // "Show me a change" (#947) is an assist like any other: same attempt gate,
  // same ladder turn, same in-flight/exhaustion disabling. It stays available on
  // the Socratic tier by design (#864 §4.2 — Socratic changes the tutor's
  // default contract, it does not remove the escape hatch), and what it returns
  // is still gated behind the earned-Accept comprehension check before any code
  // moves. The learner's draft (if any) rides along and is left in the box.
  const proposeGuarded = useCallback(
    (message?: string) => guardAction(() => void proposeFix(message)),
    [guardAction, proposeFix]
  );

  // Review idempotence: a review of an unchanged buffer is the same answer for
  // another ladder turn (the audit found ten of them in a row on one lesson).
  // Latch the reviewed buffer and withdraw the CTA until the code actually
  // changes; a failed review clears the latch so it stays retryable.
  const [reviewedCode, setReviewedCode] = useState<string | null>(null);
  const alreadyReviewed = reviewedCode !== null && reviewedCode === getCode();
  const handleReview = useCallback(async () => {
    const reviewing = getCode();
    setReviewedCode(reviewing);
    const ok = await review();
    if (!ok) setReviewedCode(null);
  }, [getCode, review]);

  // Socratic-entry analytics (#864): fire once per lesson when the ladder
  // lands on the Socratic tier (the helper session-dedupes as well).
  useEffect(() => {
    if (tier === "socratic" && eventCtx) trackSocraticModeEntered(eventCtx);
  }, [tier, eventCtx]);

  // Self-serve reset (#864 P2-5): relays the server verdict — the once+cooldown
  // guards live inside the SECURITY DEFINER RPC, this only reports honestly.
  const [resetting, setResetting] = useState(false);
  const [resetFailed, setResetFailed] = useState(false);
  const handleReset = useCallback(async () => {
    setResetting(true);
    setResetFailed(false);
    const outcome = await requestReset();
    setResetting(false);
    if (outcome.allowed) {
      if (eventCtx) trackAssistResetUsed(eventCtx);
    } else if (outcome.reason === "error") {
      setResetFailed(true);
    }
  }, [requestReset, eventCtx]);

  // An answer-only pane shows the reply to "Explain this error" and none of
  // the chat, which can hold proposals and answers from an earlier visit.
  const shownMessages: PartnerMessage[] = !answerOnly
    ? messages
    : explanation
      ? [{ role: "ai", response: explanation }]
      : [];

  return (
    <div
      ref={rootRef}
      className={cn(
        "flex flex-col overflow-hidden rounded-md border bg-card",
        className
      )}
    >
      {/* Collapsible (#770): the whole pane folds to its header so the reading
          column can be reclaimed. Starts open. */}
      <div className="flex shrink-0 items-start border-b border-border">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls="ai-partner-body"
          className="flex min-w-0 flex-1 flex-col gap-2 px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex w-full items-center gap-2">
            <Robot
              size={18}
              weight="duotone"
              className="text-primary"
              aria-hidden="true"
            />
            <h2 className="font-display text-sm font-extrabold text-text">
              {t("title")}
            </h2>
            {/* Meter lives at the row's right edge (owner 2026-07-31): the
                text/chat column keeps the width. */}
            <span className="ml-auto flex items-center gap-2">
              <AssistMeter tier={tier} counts={counts} />
              <CaretDown
                size={14}
                weight="bold"
                aria-hidden="true"
                className={cn(
                  "text-text-3 transition-transform",
                  !open && "-rotate-90"
                )}
              />
            </span>
            <span className="sr-only">{tLesson("toggleSection")}</span>
          </div>
          <p className="text-xs text-text-3">
            {disabled
              ? t("completed")
              : answerOnly
                ? t("explainError.answerOnly")
                : t("subtitle")}
          </p>
          {/* The meter changes unit AND resets (8/8 assists → 1/20 guiding
              turns) when the ladder reaches the Socratic rung. One sentence in
              the header says so; the accounting is untouched. */}
          {tier === "socratic" && (
            <p className="text-xs text-text-3">{t("socratic.transition")}</p>
          )}
        </button>
      </div>

      {/* Attempt-gate notice (#865, tightened 2026-07-31): one direct line, no
          buttons — the learner runs the tests with the main Run button and asks
          again. role="status" announces it politely without stealing focus. */}
      {open && nudgeVisible && (
        <div
          role="status"
          className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2.5 [background:var(--accent-bg)]"
        >
          <p className="text-xs font-bold text-text">
            {t("attemptNudge.title")}
          </p>
        </div>
      )}

      {/* The empty state is now the composer itself (#944): the invitation line
          sits directly above the question box in the footer, so there is still
          no reserved conversation area (the #770 compactness holds). The pane
          only grows once there are messages to show. */}
      {open && shownMessages.length > 0 && (
        <MessageList
          messages={shownMessages}
          onApply={onApply}
          getCode={getCode}
          onVerify={verifyCheck}
          eventCtx={eventCtx}
          // `relative` makes the scroll box the containing block of the
          // absolutely positioned sr-only text in its diff cards; without it
          // that text escapes the clip and stretches the panel or the page.
          className={
            answerOnly
              ? "relative max-h-96 overflow-y-auto"
              : "relative h-96 min-h-36 resize-y overflow-y-auto"
          }
        />
      )}

      {/* Socratic banner removed (owner 2026-07-31): the tier shift shows in
          the assist meter; the sentence crowded the thinking indicator. The
          Socratic behavior itself (#864 §4.4) is unchanged. */}

      {/* True exhaustion (#864, turn 31): the tutor hands off to the community
          — it does not go silent and it never shows a paywall shape. No
          padlock iconography; the reset affordance states its once+cooldown
          guards honestly. */}
      {open && budgetExhausted && (
        <div className="shrink-0 space-y-2 border-t border-border px-4 py-3">
          <p className="text-sm font-bold text-text">{t("exhausted.title")}</p>
          <p className="text-xs text-text-3">{t("exhausted.body")}</p>
          <Button
            asChild
            variant="secondary"
            size="sm"
            className="w-full gap-1.5"
          >
            <Link href="/community/help">
              <UsersThree size={14} weight="duotone" aria-hidden="true" />
              {t("exhausted.communityCta")}
            </Link>
          </Button>
          {resetState === "available" && (
            <div className="space-y-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleReset}
                disabled={resetting}
                className="w-full"
              >
                {t("exhausted.resetCta")}
              </Button>
              <p className="text-[11px] text-text-3">
                {t("exhausted.resetReady")}
              </p>
              {resetFailed && (
                <p className="text-[11px] text-danger">
                  {t("exhausted.resetError")}
                </p>
              )}
            </div>
          )}
          {resetState === "cooldown" && resetAvailableAt != null && (
            <p className="text-[11px] text-text-3">
              {t("exhausted.resetCooldown", {
                date: format.dateTime(new Date(resetAvailableAt), {
                  dateStyle: "medium",
                }),
              })}
            </p>
          )}
          {resetState === "used" && (
            <p className="text-[11px] text-text-3">
              {t("exhausted.resetUsed")}
            </p>
          )}
        </div>
      )}

      {open && spendCapped && (
        <div className="shrink-0 border-t border-border px-4 py-2">
          <p className="text-xs text-text-3">{t("messages.spendCapped")}</p>
        </div>
      )}

      {open && error && !spendCapped && (
        <div className="shrink-0 border-t border-border px-4 py-2">
          <p className="text-xs text-danger">
            {errorKind === "noChange"
              ? t("messages.errorNoChange")
              : errorKind === "billed"
                ? t("messages.errorBilled")
                : t("messages.error")}
          </p>
        </div>
      )}

      {open && loading && (
        <div className="shrink-0 px-4 py-2">
          <p className="flex items-center gap-2 text-xs text-text-3">
            <span
              className="h-3 w-3 animate-spin rounded-full border-2 border-primary border-t-transparent"
              aria-hidden="true"
            />
            {t("messages.loading")}
          </p>
        </div>
      )}

      {/* Post-pass idiomatic review (LX-C9): an opt-in CTA shown ONLY after a
          passing run. It spends a paid assist like any other billed action, so
          it hard-disables on budgetExhausted. It is intentionally NOT gated by
          `disabled` (lesson complete) — reviewing the solution you just passed
          is the whole point. While a quiz block is unanswered (LX-C1/F18) the
          pane is not mounted, or is mounted answer-only, which leaves this
          out. It needs no attempt-gate guard either: a passing run implies the
          tests ran. */}
      {open && solutionPassed && !answerOnly && (
        <div className="shrink-0 border-t border-border px-3 pt-3">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void handleReview()}
            disabled={loading || budgetExhausted || alreadyReviewed}
            className="w-full gap-1.5"
          >
            <MagnifyingGlass size={14} weight="duotone" aria-hidden="true" />
            {t("actions.review")}
          </Button>
          <p className="mt-1.5 text-[11px] text-text-3">
            {alreadyReviewed
              ? t("actions.reviewedHint")
              : t("actions.reviewHint")}
          </p>
        </div>
      )}

      {/* Composer footer (#944): the free-text ask, plus the conditional
          "show me a change" action, in one framed block at the bottom of the
          pane. Both spend the same ladder and both route through the attempt
          gate, so the guards of #864/#865 apply to the question box. When the
          chat is still empty this block doubles as the empty state. Not
          rendered in an answer-only pane: there the tutor takes no question. */}
      {open && !answerOnly && (
        <div className="shrink-0 space-y-2.5 border-t border-border p-3">
          {messages.length === 0 && (
            <p className="text-sm text-text-3">{t("composer.empty")}</p>
          )}
          <Composer
            onSend={askGuarded}
            // Offered only once a run has actually FAILED, and withdrawn again
            // at exhaustion where the community handoff takes over. (The
            // Composer also hard-disables it on `budgetExhausted`, so it can
            // never fire even if it were rendered in that state.)
            // Withdrawn again once the solution passes: `hasFailedRun` is
            // sticky by design, but on a passing buffer the model has nothing
            // to change and the schema still forces it to invent an edit — a
            // billed turn for a no-op or a 502. The review CTA above owns that
            // state.
            onPropose={
              hasFailedRun && !solutionPassed && !budgetExhausted
                ? proposeGuarded
                : undefined
            }
            disabled={loading || disabled}
            pending={loading}
            budgetExhausted={budgetExhausted}
          />
        </div>
      )}
    </div>
  );
}
