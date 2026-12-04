"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  ArrowCounterClockwise,
  ArrowDown,
  CheckCircle,
  Eye,
  Lightbulb,
  MagicWand,
  Trophy,
  X,
} from "@phosphor-icons/react";
import {
  challengeKindFor,
  trackChallengeFailed,
  trackChallengeRun,
  trackChallengeSolved,
  trackChallengeStarted,
  trackAttemptGateNudgeShown,
  trackSolutionRevealed,
  trackStuckNudgeShown,
} from "@/lib/analytics/events";
import { Button } from "@/components/ui/button";
import { AuthModal } from "@/components/auth/auth-modal";
import { cn } from "@/lib/utils";
import { shouldShowEncouragement } from "@/lib/gamification/celebration";
import type { BuildServiceFailure } from "@/lib/build-server/failure";
import { DEPLOY_EDITOR_ANCHOR_ID } from "@/lib/deploy/scroll";
import {
  CHALLENGE_PROOF_EVENT,
  LESSON_COMPLETE_ERROR_EVENT,
  LESSON_COMPLETE_EVENT,
  dispatchLessonEvent,
  onLessonEvent,
} from "@/lib/lessons/lesson-events";
import { readDraft } from "@/lib/editor/draft-storage";
import { announceRunState } from "@/lib/lessons/run-state";
import { CodeEditor, resetEditorStorage } from "./code-editor";
import { canFormatLanguage } from "./formatting";
import { Stopwatch } from "./stopwatch";
import { OutputPanel } from "./output-panel";
import { ChallengeRunner } from "./challenge-runner";
import { AiPartnerPane } from "./ai-partner/ai-partner-pane";
import { buildOutputText, errorRowText } from "./build-output";
import type {
  ChallengeInterfaceProps,
  ChallengeState,
  CodeEditorHandle,
  EditorMarker,
  ExecutionResult,
} from "./types";

/** The deploy success card asking for this lesson's normal submit. */
const REQUEST_SUBMIT_EVENT = "superteam:request-submit";

// Submit verdict state machine (#942 PR A). `judging` renders while the
// server-side save is in flight; `accepted`/`rejected` are the server's
// verdict, driven by the existing event contract (isAlreadyCompleted flip /
// superteam:lesson-complete-error) — the grading path itself is untouched.
type Verdict = "idle" | "judging" | "accepted" | "rejected";

// Duration of the accepted-flash on the editor card (green flash settling to
// amber, brand-guide terminal-frame treatment). Mirrors the CSS animation.
const VERDICT_FLASH_MS = 600;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Turns a run's test results into the compact summary string the AI Partner
 * route feeds the model as context (e.g. "2/3 passing; failing: rejects
 * negative input"). Returns a neutral placeholder before the learner has run
 * anything, since the route always expects a string.
 */
function summarize(executionResult: ExecutionResult | null): string {
  const results = executionResult?.testResults;
  if (!results || results.length === 0) return "No tests run yet";

  const passing = results.filter((r) => r.passed).length;
  const failing = results.filter((r) => !r.passed);
  if (failing.length === 0) {
    return `${passing}/${results.length} passing`;
  }

  const failingNames = failing.map((r) => r.testCase.description).join(", ");
  return `${passing}/${results.length} passing; failing: ${failingNames}`;
}

export function ChallengeInterface({
  lessonId,
  userId,
  blockKey,
  codePart,
  courseId,
  courseSlug,
  lessonSlug,
  taskSlot,
  sectionsSlot,
  initialCode,
  language,
  buildType,
  isDeployable,
  tests,
  hints,
  solution,
  xpReward,
  earnedXp,
  isAlreadyCompleted,
  isEnrolled: isEnrolledProp,
  onEnroll,
  onComplete,
  aiSuppressed = false,
  readOnly = false,
  capstoneAiOff = false,
  className,
}: ChallengeInterfaceProps) {
  const t = useTranslations("lesson");
  const tCommon = useTranslations("common");
  const tCourses = useTranslations("courses");
  const tA11y = useTranslations("a11y");

  // Default to true for backwards compatibility
  const isEnrolled = isEnrolledProp ?? true;

  // A lesson with several code blocks keeps each one's saved work apart. A
  // single-block lesson has no scope.
  const storageScope = codePart ? blockKey : undefined;

  // Monaco loads after this renders and only then restores the draft, so a
  // Run before that gets the draft from here. A course preview has no draft.
  const [code, setCode] = useState(
    () =>
      (readOnly ? null : readDraft(lessonId, storageScope, userId)) ??
      initialCode
  );
  const [challengeState, setChallengeState] = useState<ChallengeState>({
    status: "idle",
    executionResult: null,
  });
  const [pendingSubmit, setPendingSubmit] = useState(false);
  // The last build ended without a verdict (service unavailable, busy, timed
  // out). Kept apart from `challengeState` on purpose: it is not a run, so it
  // must not reach the fail streak, the stuck nudge, the attempt gate, the AI
  // Partner's test summary or the challenge analytics, all of which hang off
  // `handleResult`.
  const [serviceFailure, setServiceFailure] =
    useState<BuildServiceFailure | null>(null);

  // Verdict state machine (#942 PR A). A lesson already completed on mount
  // starts settled at `accepted` — no flash for a prior visit's verdict.
  const [verdict, setVerdict] = useState<Verdict>(
    isAlreadyCompleted ? "accepted" : "idle"
  );
  // True during the ~600ms green-flash on the editor card; the Accepted card
  // appears once the flash settles to amber. Reduced motion skips the flash
  // entirely (instant settle).
  const [verdictFlash, setVerdictFlash] = useState(false);
  // The Accepted card is a one-shot acknowledgement of a submission made in
  // this session, dismissible because the editor underneath is read-only and
  // shows the accepted code (#1244) — leaving the blurred card up just hides
  // it. It never opens on a revisit; `submittedRef` is what separates a fresh
  // acceptance from an already-completed lesson loading in.
  const [acceptedCardOpen, setAcceptedCardOpen] = useState(false);
  const submittedRef = useRef(false);
  const [rejectReason, setRejectReason] = useState<string | null>(null);
  const isComplete = verdict === "accepted";

  // Struggling-encouragement state (LX-B11 / F11, R10): count consecutive
  // failed runs; a passing run resets the counter and the dismissal.
  const [consecutiveFails, setConsecutiveFails] = useState(0);
  const [encouragementDismissed, setEncouragementDismissed] = useState(false);

  // Stuck-nudge v1 (LX-C4): once the encouragement threshold is crossed AND the
  // challenge ships authored hints, the same banner offers to reveal one hint at
  // a time in-editor (the free authored-hint channel, never the AI chat). A
  // passing run resets the reveal. `nudgeShownRef` records whether the nudge was
  // ever surfaced this attempt so the eventual solve can be tagged postNudge.
  const nudgeShownRef = useRef(false);

  // Solution-reveal soft-gate (LX-C6). The reference solution already ships in
  // the client payload; this gates it behind a deliberate, confirmed click
  // (never auto-shown, never refused — one-tap override, AIE-27). Confirming
  // logs the reveal and best-effort reschedules the lesson into the review
  // queue; the XP path is untouched (xpPerLesson is fixed on-chain — the only
  // consequence is review-scheduling + framing).
  const [solutionGate, setSolutionGate] = useState<
    "closed" | "confirming" | "revealed"
  >("closed");
  // Honest copy (AIE-27): the "marked for review" note is claimed ONLY after the
  // server confirms the reschedule (2xx + scheduled=true). The reschedule is
  // best-effort — it no-ops for an anonymous learner (401) and can fail
  // transiently — so until it is confirmed the revealed panel makes no queue
  // claim, only self-study guidance.
  const [reviewScheduled, setReviewScheduled] = useState(false);

  // Analytics (LX-F1): challenge lifecycle events compose alongside the
  // existing state. The fail streak is mirrored in a ref because the state
  // above updates functionally (no synchronous read at event time), and side
  // effects inside state updaters would double-fire under StrictMode.
  const challengeKind = challengeKindFor(language, buildType);
  const failStreakRef = useRef(0);

  const editorHandle = useRef<CodeEditorHandle>(null);
  const editorAreaRef = useRef<HTMLDivElement>(null);
  const editorAnchorId = useId();

  // challenge_started = first genuine interaction, never a page view. A
  // keystroke in the editor area is that signal for edit-first learners
  // (CodeEditor also calls onChange with a draft it restores on mount, so
  // onChange can't be used); run-first learners are covered in handleResult.
  // trackChallengeStarted dedupes per lesson per session.
  useEffect(() => {
    const el = editorAreaRef.current;
    if (!el) return;
    const fireStarted = () =>
      trackChallengeStarted({ lessonId, courseId, challengeKind });
    el.addEventListener("keydown", fireStarted, { capture: true });
    return () =>
      el.removeEventListener("keydown", fireStarted, { capture: true });
  }, [lessonId, courseId, challengeKind]);

  // Sync when the async DB check resolves after mount.
  // Also fires when lesson-client sets isCompleted=true after API returns —
  // that flip IS the acceptance verdict. The editor card plays the brand-guide
  // green-flash-settling-to-amber treatment (skipped under reduced motion),
  // then the Accepted card shows the earned XP. No confetti here: celebration
  // is reserved for deploy + credential-mint milestones (LX-B11).
  const prevIsAlreadyCompleted = useRef(isAlreadyCompleted ?? false);
  useEffect(() => {
    if (isAlreadyCompleted && !prevIsAlreadyCompleted.current) {
      setVerdict("accepted");
      setRejectReason(null);
      // The flash and the Accepted card belong to THIS submission. A revisit
      // (mount already completed, or the async DB check resolving into the
      // same flip) gets the read-only editor and the toolbar's lock note
      // instead — the card would only sit over the learner's accepted code.
      if (submittedRef.current) {
        setAcceptedCardOpen(true);
        if (!prefersReducedMotion()) setVerdictFlash(true);
      }
    }
    prevIsAlreadyCompleted.current = isAlreadyCompleted ?? false;
  }, [isAlreadyCompleted]);

  // The flash is one-shot: settle to amber after the animation runs.
  useEffect(() => {
    if (!verdictFlash) return;
    const id = setTimeout(() => setVerdictFlash(false), VERDICT_FLASH_MS);
    return () => clearTimeout(id);
  }, [verdictFlash]);

  // Below lg the output panel stacks under the editor, often past the fold, and
  // swipes on Monaco don't chain to the page, so bring a run's result into view.
  // At lg a single editor is locked to the viewport, but several stack and the
  // page scrolls, so they need it too.
  //
  // A passing deployable build is left alone: the deploy panel scrolls to itself
  // on the same run, and this would pull the learner back off their next step.
  // It has to check success because a compile error comes back with a uuid too.
  const outputPanelRef = useRef<HTMLDivElement>(null);
  const executionResult = challengeState.executionResult;
  const lockedAtLg = !codePart;
  useEffect(() => {
    // A build without a verdict puts its notice in the same panel.
    if (!executionResult && !serviceFailure) return;
    if (
      !serviceFailure &&
      isDeployable &&
      executionResult?.success &&
      executionResult.buildUuid
    ) {
      return;
    }
    if (lockedAtLg && window.matchMedia?.("(min-width: 1024px)").matches) {
      return;
    }
    outputPanelRef.current?.scrollIntoView?.({
      block: "nearest",
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }, [executionResult, serviceFailure, isDeployable, lockedAtLg]);

  // Escape dismisses the Accepted card, alongside the close button and a click
  // on the backdrop. The card is not a modal — it never traps focus — so the
  // listener lives on the document.
  useEffect(() => {
    if (!acceptedCardOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAcceptedCardOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [acceptedCardOpen]);

  const [panelHeight, setPanelHeight] = useState(120);
  // null = default 50/50 (both columns flex-1); a number = the user dragged the
  // text column to that pixel width. Starting null keeps the split even.
  const [leftWidth, setLeftWidth] = useState<number | null>(null);
  const resizeRef = useRef<{ startY: number; startHeight: number } | null>(
    null
  );
  const splitResizeRef = useRef<{ startX: number; startWidth: number } | null>(
    null
  );
  const leftColRef = useRef<HTMLDivElement>(null);

  // The AI Partner sits at the bottom of the left reading column and is ALWAYS
  // mounted (#770). It used to reveal only once a scroll sentinel hit the
  // viewport, but in the compact full-height layout the left column scrolls
  // internally and that sentinel could never intersect — the tutor was simply
  // unreachable. `aiSuppressed` (an unanswered quiz block, LX-C1/F18) still
  // hides it.
  // `capstoneAiOff` (#867) beats `aiSuppressed`: the capstone never gets a
  // tutor, so the pane is not mounted at all — and unlike quiz suppression the
  // slot is not left empty, it carries the explanation rendered below.
  const aiVisible = !aiSuppressed && !capstoneAiOff;

  // What the AI Partner is told about the last failed build: the text the
  // learner can see for it, and nothing once they edit the code (it is about
  // the code that was built). "" when there is nothing to send.
  const [buildOutputStale, setBuildOutputStale] = useState(false);
  const buildOutput = buildOutputStale
    ? ""
    : buildOutputText(challengeState.executionResult, (marker) =>
        errorRowText(t, marker)
      );

  // "Explain this error" (Output tab) is the one AI action that also works
  // while a quiz is unanswered. It then mounts the pane in its answer-only
  // form, on the first click. Three things keep it off:
  // - the capstone, which has no tutor;
  // - a later code part: the route coaches against the lesson's first one;
  // - an unanswered quiz for a learner who is not enrolled. They cannot answer
  //   the quiz, so today the tutor never opens for them in such a lesson.
  const [explainRequests, setExplainRequests] = useState(0);
  const [tutorAvailable, setTutorAvailable] = useState(true);
  const canExplainError =
    !capstoneAiOff &&
    (!codePart || codePart.number === 1) &&
    (aiVisible || isEnrolled);
  const paneMounted = aiVisible || (canExplainError && explainRequests > 0);
  const handleExplainError = useCallback(
    () => setExplainRequests((count) => count + 1),
    []
  );

  // Attempt-gate signal (#865, replaces the #770 hard think-first lock): the
  // AI Partner is never locked, but until the learner has run the tests at
  // least once on this challenge, its first use surfaces a soft nudge with a
  // free one-tap override. Session-scoped by design — the nudge is a gentle
  // per-visit suggestion, not a persisted gate, so nothing is stored.
  const [hasRunTests, setHasRunTests] = useState(false);
  // Propose-visibility signal (#947): the AI Partner offers "Show me a change"
  // only once the learner has seen a run FAIL — a concrete diff is never the
  // opening move. Sticky for the visit (a later pass does not retract it) and,
  // like `hasRunTests`, session-scoped rather than persisted.
  const [hasFailedRun, setHasFailedRun] = useState(false);
  // Whether the last verdict was a pass. The AI Partner reads it to swap the
  // billed Propose turn for Review. Clear and a run without a verdict keep it;
  // only a new verdict or Reset (the starter code again) changes it.
  const [lastRunPassed, setLastRunPassed] = useState(false);
  // Each Reset counts up, so the runner drops a result that a Reset overtook.
  const [resetCount, setResetCount] = useState(0);
  const runButtonRef = useRef<HTMLButtonElement>(null);

  // The code lesson-client holds as this part's proof. Once the editor stops
  // matching it the proof is withdrawn, so a completion POST never carries code
  // the learner has since changed.
  const submittedCodeRef = useRef<string | null>(null);
  const onSubmittedCodeEdited = codePart?.onSubmittedCodeEdited;
  // The editor's text changed after the current run read it.
  const editedSinceRunStartRef = useRef(false);

  const handleCodeChange = useCallback(
    (newCode: string) => {
      setCode(newCode);
      editedSinceRunStartRef.current = true;
      setBuildOutputStale(true);
      // Editing after a rejection is the natural retry — clear the verdict.
      setVerdict((v) => (v === "rejected" ? "idle" : v));
      if (
        submittedCodeRef.current !== null &&
        submittedCodeRef.current !== newCode
      ) {
        submittedCodeRef.current = null;
        onSubmittedCodeEdited?.();
      }
    },
    [onSubmittedCodeEdited]
  );

  // For code that comes from outside the editor. The editor owns its text and
  // `code` trails it, so `code` is never written back in: by the time React
  // commits a change the learner may have typed more.
  const replaceCode = useCallback((next: string) => {
    setCode(next);
    editorHandle.current?.replaceCode(next);
  }, []);

  // For anything that acts on the learner's code: what's on screen now, which
  // `code` can trail by a slow commit. `code` covers the time before Monaco has
  // loaded.
  const readCode = useCallback(
    () => editorHandle.current?.getEditor()?.getValue() ?? code,
    [code]
  );

  // A new run retires the previous build's notice; it comes back only if this
  // run ends the same way.
  // It also retires the last build's markers in the editor.
  const handleRunStart = useCallback(() => {
    setServiceFailure(null);
    editedSinceRunStartRef.current = false;
    editorHandle.current?.clearMarkers();
    // The Output tab shows the run is in flight until a result replaces it.
    setChallengeState((prev) => ({ ...prev, status: "running" }));
  }, []);

  // Every end path passes here, after any result. A result has already set
  // success or error. A run without one (no verdict) goes back to the status
  // of the last result, which stays on screen.
  const handleRunEnd = useCallback(() => {
    setChallengeState((prev) =>
      prev.status !== "running"
        ? prev
        : {
            ...prev,
            status: prev.executionResult
              ? prev.executionResult.success
                ? "success"
                : "error"
              : "idle",
          }
    );
  }, []);

  const handleSelectMarker = useCallback((marker: EditorMarker) => {
    editorHandle.current?.goTo(marker.line, marker.column);
  }, []);

  const handleRetryBuild = useCallback(() => {
    // The run button owns the run (current code, in-flight lock, completed
    // lock), so the retry presses it rather than duplicating that.
    runButtonRef.current?.click();
  }, []);

  const handleResult = useCallback(
    (result: ExecutionResult) => {
      setServiceFailure(null);
      // The markers are positions in the text that was built. If the learner
      // typed while the build ran, they would point at the wrong text.
      if (result.markers?.length && !editedSinceRunStartRef.current) {
        editorHandle.current?.setMarkers(result.markers);
      } else {
        editorHandle.current?.clearMarkers();
      }
      // The same holds for the build output the AI Partner is sent.
      setBuildOutputStale(editedSinceRunStartRef.current);
      setChallengeState((prev) => ({
        ...prev,
        status: result.success ? "success" : "error",
        executionResult: result,
      }));
      setLastRunPassed(result.success);
      // Any run result — pass or fail — counts as an attempt: seeing the
      // tests fail is exactly what the attempt-gate nudge asks for (#865).
      setHasRunTests(true);
      // Lifecycle events (LX-F1): a run reaching a result IS an interaction,
      // so run-first learners get their challenge_started here (deduped).
      const ctx = { lessonId, courseId, challengeKind };
      trackChallengeStarted(ctx);
      trackChallengeRun(ctx);
      if (result.success) {
        failStreakRef.current = 0;
        trackChallengeSolved(ctx, { postNudge: nudgeShownRef.current });
        nudgeShownRef.current = false;
        setConsecutiveFails(0);
        setEncouragementDismissed(false);
      } else {
        failStreakRef.current += 1;
        trackChallengeFailed(ctx, failStreakRef.current);
        setConsecutiveFails((prev) => prev + 1);
        setHasFailedRun(true);
      }
    },
    [lessonId, courseId, challengeKind]
  );

  // Stuck-nudge visibility (LX-C4) — the same threshold + dismissal that drive
  // the encouragement copy, further gated on there being an authored hint to
  // surface. Authored hints are a static content channel, so revealing one is
  // safe even while the AI pane is suppressed (LX-C1/F18): the nudge points at
  // hints, never at the tutor.
  const hasHints = hints.length > 0;
  const nudgeVisible =
    shouldShowEncouragement(consecutiveFails) &&
    !encouragementDismissed &&
    !isComplete;
  const hintNudgeVisible = nudgeVisible && hasHints;

  // One `stuck_nudge_shown` per lesson exposure (the event helper dedupes), and
  // record the exposure so the eventual solve is tagged postNudge.
  useEffect(() => {
    if (!hintNudgeVisible) return;
    nudgeShownRef.current = true;
    trackStuckNudgeShown(
      { lessonId, courseId, challengeKind },
      consecutiveFails
    );
  }, [hintNudgeVisible, consecutiveFails, lessonId, courseId, challengeKind]);

  const hasSolution =
    typeof solution === "string" && solution.trim().length > 0;

  const handleConfirmRevealSolution = useCallback(() => {
    setSolutionGate("revealed");
    setReviewScheduled(false);
    trackSolutionRevealed({ lessonId, courseId, challengeKind });
    // Best-effort reschedule into the review queue. The reveal itself never
    // blocks on this: an anonymous learner (401) or a transient failure still
    // gets the solution — only the review row is skipped. The revealed panel
    // claims "marked for review" ONLY if this confirms (2xx + scheduled=true),
    // so the copy never asserts a reschedule that did not happen.
    void fetch("/api/lessons/reveal-solution", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ courseSlug, lessonSlug }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { scheduled?: unknown } | null) => {
        if (body && body.scheduled === true) setReviewScheduled(true);
      })
      .catch(() => {});
  }, [lessonId, courseId, challengeKind, courseSlug, lessonSlug]);

  // A run in flight stays in flight: its result still arrives, so the Output
  // tab keeps saying so.
  const handleClearOutput = useCallback(() => {
    setServiceFailure(null);
    setChallengeState((prev) => ({
      ...prev,
      status: prev.status === "running" ? "running" : "idle",
      executionResult: null,
    }));
  }, []);

  // Format and Reset change the code, so they are off whenever the editor is
  // locked: after the accepted verdict, and in a course preview.
  const editorLocked = isComplete || readOnly;
  const editorLockedTitle = readOnly
    ? t("previewReadOnly")
    : isComplete
      ? t("challengeLocked")
      : undefined;

  // The button is only offered for languages we can actually format.
  const canFormat = canFormatLanguage(language);
  // A formatter that does nothing must SAY so. Success is silent — the
  // reformatted buffer is its own feedback — but every other outcome gets a
  // short localized note, which is what the original silent no-op lacked.
  const [formatNote, setFormatNote] = useState<string | null>(null);
  const handleFormat = useCallback(async () => {
    if (isComplete || readOnly) return;
    const status = await editorHandle.current?.format();
    setFormatNote(
      !status || status === "formatted"
        ? null
        : t(
            status === "syntax-error"
              ? "formatSyntaxError"
              : status === "unchanged"
                ? "formatUnchanged"
                : "formatUnsupported"
          )
    );
  }, [isComplete, readOnly, t]);

  // The note is transient — it explains one click, and must not linger over
  // the next edit.
  useEffect(() => {
    if (!formatNote) return;
    const id = setTimeout(() => setFormatNote(null), 5000);
    return () => clearTimeout(id);
  }, [formatNote]);

  const handleReset = useCallback(() => {
    // Resetting a completed challenge would wipe the accepted code the locked
    // editor is showing, so the lock covers it too. A course preview shows the
    // starter and keeps no draft, so there is nothing to reset.
    if (isComplete || readOnly) return;
    replaceCode(initialCode);
    editorHandle.current?.clearMarkers();
    resetEditorStorage(lessonId, storageScope, userId);
    setServiceFailure(null);
    setLastRunPassed(false);
    setResetCount((n) => n + 1);
    setChallengeState((prev) => ({
      status: prev.status === "running" ? "running" : "idle",
      executionResult: null,
    }));
  }, [
    initialCode,
    lessonId,
    storageScope,
    userId,
    isComplete,
    readOnly,
    replaceCode,
  ]);

  // Every submit path ends here (the toolbar, the deploy card, an enrolment
  // that lands after a pass). It waits for a run in flight: a pending submit
  // completes when the run ends, because this callback changes then and the
  // auto-complete effect below runs again.
  const completeLesson = useCallback(() => {
    if (challengeState.status === "running") return;
    setPendingSubmit(false);
    setRejectReason(null);
    submittedRef.current = true;
    setVerdict("judging");
    onComplete?.();

    // Emit custom event — lesson-client.tsx calls the API and sets
    // isAlreadyCompleted=true when done, which triggers the completion overlay.
    // The submitted code travels with the event so the server can re-validate
    // it authoritatively (the browser test pass is UX-only).
    dispatchLessonEvent(LESSON_COMPLETE_EVENT, {
      lessonId,
      blockKey,
      submittedCode: readCode(),
    });
  }, [challengeState.status, lessonId, blockKey, onComplete, readCode]);

  const pendingPartCount = codePart?.pendingParts.length ?? 0;
  const handleSubmit = useCallback(() => {
    // Every Submit path (the toolbar, the deploy card's request) waits for the
    // run in flight: its result may change what is submitted.
    if (challengeState.status === "running") return;
    // A course preview is read-only: nothing is submitted from it.
    if (readOnly) return;
    const submittedCode = readCode();
    if (codePart) submittedCodeRef.current = submittedCode;
    const stashProof = () =>
      dispatchLessonEvent(CHALLENGE_PROOF_EVENT, {
        lessonId,
        blockKey,
        submittedCode,
      });
    // Other parts still to go: hold this one and say so in the part strip. The
    // verdict stays idle and enrolment waits for the last part, so the bank and
    // the POST only ever see the whole lesson.
    if (pendingPartCount > 0) {
      stashProof();
      return;
    }
    if (!isEnrolled) {
      // Tests passed but not enrolled — prompt enrollment. Stash the passing
      // code first so it is banked if the learner is anonymous and chooses
      // "Later" at the sign-in prompt (LX-A4c).
      stashProof();
      setPendingSubmit(true);
      return;
    }
    completeLesson();
  }, [
    challengeState.status,
    codePart,
    pendingPartCount,
    isEnrolled,
    completeLesson,
    lessonId,
    blockKey,
    readCode,
    readOnly,
  ]);

  // A deployable lesson's Submit also lives on the deploy success card, next to
  // the program that was just deployed. It asks for the SAME submit — the
  // enrollment gate, the grading and the verdict all stay here.
  useEffect(() => {
    if (!isDeployable) return;
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ lessonId: string }>).detail;
      if (detail?.lessonId !== lessonId) return;
      handleSubmit();
    };
    window.addEventListener(REQUEST_SUBMIT_EVENT, handler);
    return () => window.removeEventListener(REQUEST_SUBMIT_EVENT, handler);
  }, [isDeployable, lessonId, handleSubmit]);

  // The deploy card's Submit waits for a run too: tell it each change, and
  // "not running" when the editor goes away mid-run.
  const runInFlight = challengeState.status === "running";
  useEffect(() => {
    if (isDeployable) announceRunState(lessonId, runInFlight);
  }, [isDeployable, lessonId, runInFlight]);
  useEffect(() => {
    if (!isDeployable) return;
    return () => announceRunState(lessonId, false);
  }, [isDeployable, lessonId]);

  // A build refused for an expired session offers sign-in, not a retry.
  const [signInOpen, setSignInOpen] = useState(false);
  const openSignIn = useCallback(() => setSignInOpen(true), []);

  // Auto-complete when user enrolls after passing all tests
  useEffect(() => {
    if (pendingSubmit && isEnrolled && !isComplete) {
      completeLesson();
    }
  }, [pendingSubmit, isEnrolled, isComplete, completeLesson]);

  // Server-side completion failed (e.g. a hidden test the browser never ran, or
  // a missing on-chain enrollment). lesson-client.tsx runs the completion API
  // and fires this with a localized reason; that IS the rejection verdict.
  useEffect(
    () =>
      onLessonEvent(LESSON_COMPLETE_ERROR_EVENT, (detail) => {
        if (detail.lessonId !== lessonId) return;
        if (detail.blockKey && detail.blockKey !== blockKey) return;
        setPendingSubmit(false);
        setVerdict("rejected");
        setRejectReason(detail.message);
      }),
    [lessonId, blockKey]
  );

  // A rejection the learner has since fixed (they finished the quiz the submit
  // was refused for) is no longer true. lesson-client says so; the card drops
  // back to idle rather than showing a verdict about work that is now done.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ lessonId: string }>).detail;
      if (detail?.lessonId !== lessonId) return;
      setVerdict((current) => (current === "rejected" ? "idle" : current));
      setRejectReason(null);
    };
    window.addEventListener("superteam:lesson-complete-reset", handler);
    return () =>
      window.removeEventListener("superteam:lesson-complete-reset", handler);
  }, [lessonId]);

  // Vertical drag for the editor/output split — the resizer sits above the
  // output panel, so dragging up makes the output taller.
  const handleResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      resizeRef.current = { startY: e.clientY, startHeight: panelHeight };

      const handleMouseMove = (moveEvent: MouseEvent) => {
        if (!resizeRef.current) return;
        const delta = resizeRef.current.startY - moveEvent.clientY;
        const newHeight = Math.max(
          88,
          Math.min(500, resizeRef.current.startHeight + delta)
        );
        setPanelHeight(newHeight);
      };

      const handleMouseUp = () => {
        resizeRef.current = null;
        document.removeEventListener("mousemove", handleMouseMove);
        document.removeEventListener("mouseup", handleMouseUp);
      };

      document.addEventListener("mousemove", handleMouseMove);
      document.addEventListener("mouseup", handleMouseUp);
    },
    [panelHeight]
  );

  // Horizontal (X-axis) drag for the text/editor split. The text column is on
  // the left and the handle sits on its right edge, so dragging right widens
  // the text. Clamp the max against the container so the editor keeps ≥360px.
  const handleSplitResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startWidth = leftWidth ?? leftColRef.current?.clientWidth ?? 460;
      const container = leftColRef.current?.parentElement;
      const maxW = container ? Math.max(360, container.clientWidth - 360) : 900;
      splitResizeRef.current = { startX: e.clientX, startWidth };

      const handleMouseMove = (moveEvent: MouseEvent) => {
        if (!splitResizeRef.current) return;
        const delta = moveEvent.clientX - splitResizeRef.current.startX;
        const next = Math.max(
          320,
          Math.min(maxW, splitResizeRef.current.startWidth + delta)
        );
        setLeftWidth(next);
      };

      const handleMouseUp = () => {
        splitResizeRef.current = null;
        document.removeEventListener("mousemove", handleMouseMove);
        document.removeEventListener("mouseup", handleMouseUp);
      };

      document.addEventListener("mousemove", handleMouseMove);
      document.addEventListener("mouseup", handleMouseUp);
    },
    [leftWidth]
  );

  return (
    <div
      className={cn(
        "flex h-full flex-col overflow-hidden lg:flex-row",
        className
      )}
    >
      {/* LEFT: lesson text — full height, scrollable as one column. The AI
          Partner lives at the very bottom and stays hidden until the learner
          scrolls to the end of the description, then slides in (LeetCode-style
          reading pane). Below lg, `contents` flattens this so the text
          (order-1) and AI (order-4) bracket the editor/output (order-2/3).
          Hidden entirely when it would be EMPTY — the non-first editor of a
          multi-challenge lesson has no instructions, no sections, and often a
          suppressed AI pane, which rendered as a blank white card (#457). */}
      {(taskSlot || capstoneAiOff || paneMounted || sectionsSlot) && (
        <div
          ref={leftColRef}
          className={cn(
            // #942 item 4: a bordered card at lg (page background shows in the
            // gutter around and between the panes). `lg:relative` makes the
            // scrolling pane the containing block of its absolute descendants:
            // without it every `sr-only` deep in the text escapes the clip and
            // stretches the page to the full height of the text.
            "contents lg:relative lg:flex lg:min-w-0 lg:flex-col lg:overflow-auto lg:rounded-[var(--r-lg)] lg:border lg:border-border lg:bg-card",
            leftWidth === null ? "lg:flex-1" : "lg:shrink-0"
          )}
          style={leftWidth !== null ? { width: leftWidth } : undefined}
        >
          {/* Instructions + test cases. A lesson with several code blocks
            threads instructions into the FIRST editor only — later editors
            must not render an empty white rail card (#457 arrived with C1
            lesson 7's two-challenge layout). */}
          {taskSlot ? (
            <div className="order-1 lg:order-none lg:shrink-0">
              {/* The lesson text can run thousands of pixels above the editor
                  once the panes stack. */}
              <a
                href={`#${isDeployable ? DEPLOY_EDITOR_ANCHOR_ID : editorAnchorId}`}
                className="ml-4 mt-4 inline-flex items-center gap-1 text-sm font-bold text-primary underline-offset-2 hover:underline sm:ml-5 lg:hidden"
              >
                <ArrowDown size={14} weight="bold" aria-hidden="true" />
                {t("goToEditor")}
              </a>
              {taskSlot}
            </div>
          ) : null}

          {/* AI Partner — sized to its CONTENT, never a fixed box (#770). It used
            to force h-[600px] inside a max-h-[760px] envelope, which reserved a
            huge empty region below the rail once the pane became always-mounted
            and collapsible. Now it grows with the conversation and caps out,
            scrolling internally past the cap. Hidden outright when suppressed so
            no invisible controls sit in the tab order (WCAG 4.1.2). */}
          {/* Capstone AI-free notice (#867) — replaces the pane, never sits
            alongside it. Static text, no controls, so nothing enters the tab
            order; role="note" announces it as context rather than a status
            change or an error. */}
          {capstoneAiOff && (
            <div
              role="note"
              className="order-4 px-3 pb-4 pt-2 lg:order-none lg:shrink-0"
            >
              <div className="rounded-lg border border-border bg-card px-4 py-3">
                <p className="text-sm font-bold text-text">
                  {t("capstoneAiOffTitle")}
                </p>
                <p className="mt-1 text-xs text-text-3">
                  {t("capstoneAiOffBody")}
                </p>
              </div>
            </div>
          )}

          <div
            className={cn(
              "order-4 px-3 pb-4 pt-2 lg:order-none lg:shrink-0",
              !paneMounted && "hidden"
            )}
          >
            {paneMounted && (
              <AiPartnerPane
                lessonSlug={lessonSlug}
                courseSlug={courseSlug}
                getCode={readCode}
                getTestSummary={() => summarize(challengeState.executionResult)}
                getBuildOutput={() => buildOutput}
                explainRequest={explainRequests}
                answerOnly={!aiVisible}
                onAvailabilityChange={setTutorAvailable}
                onApply={replaceCode}
                disabled={isComplete}
                // The last verdict decides, not the run state or the shown
                // result: a re-run or a Clear after a pass must not reopen the
                // billed Propose turn.
                solutionPassed={lastRunPassed}
                hasRunTests={hasRunTests || isComplete}
                hasFailedRun={hasFailedRun}
                onNudgeShown={() =>
                  trackAttemptGateNudgeShown({
                    lessonId,
                    courseId,
                    challengeKind,
                  })
                }
                eventCtx={{ lessonId, courseId, challengeKind }}
                className="max-h-[560px]"
              />
            )}
          </div>

          {/* Disclosure sections (Topics / Hints / Discussion) — under the AI
            pane per the owner's reading-flow ordering (#942). */}
          {sectionsSlot && (
            <div className="order-5 px-3 pb-4 lg:order-none lg:shrink-0">
              {sectionsSlot}
            </div>
          )}
        </div>
      )}

      {/* Text/editor split resizer — lg+ only; drag right to widen the text.
          Pointless without a left column to resize. */}
      {(taskSlot || capstoneAiOff || paneMounted || sectionsSlot) && (
        <div
          className="group hidden w-2 shrink-0 cursor-col-resize bg-transparent lg:relative lg:block"
          onMouseDown={handleSplitResizeStart}
          role="separator"
          aria-orientation="vertical"
          aria-label={tA11y("resizeRailPanel")}
          tabIndex={0}
        >
          <div className="absolute left-1/2 top-1/2 h-8 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors [background:var(--resizer-handle)] group-hover:[background:var(--primary)]" />
        </div>
      )}

      {/* RIGHT: code editor + output — full height. Below lg, `contents`
          flattens this so the editor (order-2) and output (order-3) slot
          between the text (order-1) and the AI Partner (order-4). */}
      <div className="contents lg:flex lg:min-w-0 lg:flex-1 lg:flex-col lg:overflow-hidden lg:rounded-[var(--r-lg)] lg:border lg:border-border lg:bg-card">
        {/* Verdict treatment target (#942 PR A): on acceptance the card
            plays the brand-guide green flash and settles to an amber glow
            (CSS: .verdict-card in globals.css; reduced motion collapses the
            flash to an instant settle). */}
        <div
          id={isDeployable ? DEPLOY_EDITOR_ANCHOR_ID : editorAnchorId}
          tabIndex={isDeployable ? -1 : undefined}
          className="verdict-card order-2 flex min-h-0 flex-col overflow-hidden outline-none max-lg:scroll-mt-28 lg:order-none lg:flex-1"
          data-verdict={verdict}
          data-verdict-flash={verdictFlash ? "" : undefined}
        >
          {/* Which part this is, and what the learner sees between parts: a
              submitted part stays editable and says what's left, with the jump
              to it. role="status" so saving a part is announced. */}
          {codePart && (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border bg-card px-3 py-1.5">
              <p className="text-xs text-text-3">
                <span className="font-display font-bold text-text">
                  {t("codePartLabel", {
                    number: codePart.number,
                    total: codePart.total,
                  })}
                </span>{" "}
                <span role="status">
                  {codePart.submitted &&
                    pendingPartCount > 0 &&
                    verdict === "idle" &&
                    t("codePartSaved", {
                      parts: codePart.pendingParts.join(", "),
                    })}
                </span>
              </p>
              <div className="flex items-center gap-1">
                {codePart.otherParts.map((part) => (
                  <Button
                    key={part}
                    variant={
                      codePart.submitted && codePart.pendingParts.includes(part)
                        ? "push"
                        : "ghost"
                    }
                    size="sm"
                    className="text-xs"
                    onClick={() => codePart.onJumpToPart(part)}
                  >
                    {t("codePartGoTo", { number: part })}
                  </Button>
                ))}
              </div>
            </div>
          )}

          {/* Toolbar */}
          <div className="shrink-0 border-b border-border bg-card px-3 py-2.5">
            {/* Wraps rather than clips: the completed state adds both the
                "Lesson Complete!" label and the View-solution button to an
                already-full row, which overflowed the card at 1440px. */}
            <div className="flex flex-wrap items-center justify-between gap-y-1">
              <div className="flex items-center gap-2">
                <ChallengeRunner
                  runButtonRef={runButtonRef}
                  getCode={readCode}
                  tests={tests}
                  language={language}
                  buildType={buildType}
                  isDeployable={isDeployable}
                  starter={initialCode}
                  onResult={handleResult}
                  onRunStart={handleRunStart}
                  onRunEnd={handleRunEnd}
                  onServiceFailure={setServiceFailure}
                  resetCount={resetCount}
                  onSubmit={handleSubmit}
                  isComplete={isComplete}
                  isJudging={verdict === "judging"}
                  readOnly={readOnly}
                  xpReward={xpReward}
                />
              </div>

              <div className="flex items-center gap-1">
                {/* Personal stopwatch (#942 follow-up) — client-only, per
                    lesson, never wired to XP or grading. */}
                <Stopwatch
                  lessonId={
                    storageScope ? `${lessonId}::${storageScope}` : lessonId
                  }
                />
                {canFormat && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleFormat()}
                    aria-disabled={editorLocked || undefined}
                    title={editorLockedTitle}
                    className={cn(
                      "gap-1 text-xs",
                      editorLocked && "cursor-not-allowed opacity-50"
                    )}
                    aria-label={t("formatCode")}
                  >
                    <MagicWand size={16} weight="duotone" aria-hidden="true" />
                    <span className="hidden sm:inline">{t("formatCode")}</span>
                  </Button>
                )}
                {/* Reference solution is a post-completion reward, not a crutch:
                    the button only appears once the challenge is verified
                    complete, and reveals directly. The LX-C6 confirm step +
                    /api/lessons/reveal-solution review-reschedule are retained
                    below but unreachable via this path (follow-up: #770). */}
                {hasSolution && isComplete && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      setSolutionGate((s) =>
                        s === "revealed" ? "closed" : "revealed"
                      )
                    }
                    className="gap-1 text-xs"
                    aria-expanded={solutionGate !== "closed"}
                    aria-controls="reference-solution-panel"
                  >
                    <Eye size={16} weight="duotone" aria-hidden="true" />
                    <span className="hidden sm:inline">
                      {t("viewSolution")}
                    </span>
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleReset}
                  aria-disabled={editorLocked || undefined}
                  title={editorLockedTitle}
                  className={cn(
                    "gap-1 text-xs",
                    editorLocked && "cursor-not-allowed opacity-50"
                  )}
                  aria-label={t("resetCode")}
                >
                  <ArrowCounterClockwise
                    size={16}
                    weight="duotone"
                    aria-hidden="true"
                  />
                  <span className="hidden sm:inline">{t("resetCode")}</span>
                </Button>
              </div>
            </div>

            {/* Why Format did nothing. Its own line rather than a squeeze into
                the button row, so the reason is readable at any width.
                role="status" announces it politely without stealing focus. */}
            {formatNote && (
              <p role="status" className="mt-1.5 text-xs text-text-3">
                {formatNote}
              </p>
            )}

            {/* Why the toolbar is inert. Its own line rather than squeezed into
                the button row, which a completed challenge's "Lesson Complete!"
                already fills. role="note" — it is standing context, not a
                change to announce. */}
            {isComplete && (
              <p role="note" className="mt-1.5 text-xs text-text-3">
                {t("challengeLocked")}
              </p>
            )}
          </div>

          {/* Solution-reveal soft-gate panel (LX-C6). Confirming step is a
              non-blocking nudge, not a refusal: the learner can back out or
              reveal in one tap. The reveal itself is a deliberate, logged click
              that reschedules the lesson into review — the XP path is untouched.
              role="region" so the disclosure is announced; the code is read-only
              reference, never editable. */}
          {hasSolution && solutionGate !== "closed" && (
            <div
              id="reference-solution-panel"
              role="region"
              aria-label={t("solutionRevealedLabel")}
              className="shrink-0 border-b border-border bg-card px-3 py-3"
            >
              {solutionGate === "confirming" ? (
                <div className="flex flex-col gap-2">
                  <p className="text-xs text-text-3">
                    <span className="font-bold text-text">
                      {t("solutionGateTitle")}
                    </span>{" "}
                    {t("solutionGateBody")}
                  </p>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="push"
                      size="sm"
                      onClick={handleConfirmRevealSolution}
                      className="text-xs"
                    >
                      {t("solutionGateConfirm")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setSolutionGate("closed")}
                      className="text-xs"
                    >
                      {t("solutionGateCancel")}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-xs font-semibold uppercase text-text-3">
                      {t("solutionRevealedLabel")}
                    </h4>
                    <button
                      type="button"
                      onClick={() => setSolutionGate("closed")}
                      className="shrink-0 text-text-3 transition-colors hover:text-text"
                      aria-label={tCommon("close")}
                    >
                      <X size={14} weight="bold" aria-hidden="true" />
                    </button>
                  </div>
                  <pre className="max-h-64 overflow-auto rounded-md border border-border p-2.5 text-xs [background:var(--input)]">
                    <code>{solution}</code>
                  </pre>
                  <p className="text-xs text-text-3">
                    {reviewScheduled
                      ? t("solutionReviewScheduledNote")
                      : t("solutionRevealedNote")}
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Editor */}
          {/* Below lg nothing up the tree has a definite height, so `flex-1`
              and the editor's `h-full` would collapse Monaco to 5px. */}
          <div
            ref={editorAreaRef}
            className="relative h-[60vh] min-h-80 supports-[height:1svh]:h-[60svh] lg:h-auto lg:min-h-0 lg:flex-1"
          >
            <CodeEditor
              ref={editorHandle}
              lessonId={lessonId}
              userId={userId}
              storageScope={storageScope}
              initialCode={initialCode}
              language={language}
              onChange={handleCodeChange}
              // Locked once the submission is accepted. `isComplete` starts
              // true from the persisted `isAlreadyCompleted`, so the lock holds
              // across a reload, not only in the just-accepted session. The
              // editor keeps its highlighting and scrolling and still shows the
              // learner's own accepted code (CodeEditor restores it). A course
              // preview is read-only too, and opens and saves no draft.
              readOnly={isComplete || readOnly}
              keepDraft={!readOnly}
              className="h-full rounded-none border-0"
            />

            {/* Enroll overlay — tests passed but not enrolled */}
            {pendingSubmit && !isEnrolled && !isComplete && (
              <div className="absolute inset-0 flex items-center justify-center backdrop-blur-sm [background:color-mix(in_srgb,var(--bg)_60%,transparent)]">
                <div className="flex flex-col items-center gap-3 rounded-xl border-[2.5px] border-border bg-card p-6 shadow-card">
                  <Trophy
                    size={32}
                    weight="duotone"
                    className="text-accent"
                    aria-hidden="true"
                  />
                  <p className="font-display text-lg font-black">
                    {t("testsPassed")}
                  </p>
                  <p className="text-sm text-text-3">
                    {t("enrollToSaveProgress")}
                  </p>
                  <Button variant="push" size="lg" onClick={onEnroll}>
                    {tCourses("enrollNow")}
                  </Button>
                </div>
              </div>
            )}

            {/* Judging overlay — the server-side save/re-validation is in
                flight. role="status" announces it politely. */}
            {verdict === "judging" && (
              <div
                role="status"
                className="pointer-events-none absolute inset-0 flex items-center justify-center backdrop-blur-sm [background:color-mix(in_srgb,var(--bg)_60%,transparent)]"
              >
                <div className="flex flex-col items-center gap-2 rounded-xl border-[2.5px] border-border bg-card p-6 shadow-card">
                  <div className="sol-spinner" aria-hidden="true" />
                  <p className="font-display text-base font-black">
                    {t("verdictJudging")}
                  </p>
                  <p className="text-sm text-text-3">{t("savingProgress")}</p>
                </div>
              </div>
            )}

            {/* Rejected verdict — the server denied this submission. Shows the
                localized deny reason with an explicit Retry. */}
            {verdict === "rejected" && (
              <div
                role="alert"
                className="absolute inset-0 flex items-center justify-center backdrop-blur-sm [background:color-mix(in_srgb,var(--bg)_60%,transparent)]"
              >
                <div className="mx-4 flex max-w-sm flex-col items-center gap-3 rounded-xl border-[2.5px] bg-card p-6 text-center shadow-card [border-color:var(--danger-border)]">
                  <X
                    size={28}
                    weight="bold"
                    className="text-danger"
                    aria-hidden="true"
                  />
                  <p className="font-display text-lg font-black">
                    {t("verdictRejected")}
                  </p>
                  <p className="text-sm text-text-3">
                    {rejectReason ?? t("completionFailedGeneric")}
                  </p>
                  <Button
                    variant="pushOutline"
                    size="default"
                    onClick={() => {
                      setVerdict("idle");
                      setRejectReason(null);
                    }}
                  >
                    {tCommon("retry")}
                  </Button>
                </div>
              </div>
            )}

            {/* Accepted verdict — appears once the card's green flash settles
                to amber (immediately under reduced motion). Calm, no confetti:
                celebration is reserved for deploy + credential-mint milestones
                (LX-B11). Dismissible via the close button, Escape or a click
                on the backdrop: the read-only editor behind it holds the code
                that was just accepted, and the toolbar keeps the lock note. */}
            {verdict === "accepted" && !verdictFlash && acceptedCardOpen && (
              <div
                role="status"
                data-testid="accepted-verdict"
                onClick={() => setAcceptedCardOpen(false)}
                className="verdict-accepted-overlay absolute inset-0 flex items-center justify-center backdrop-blur-sm [background:color-mix(in_srgb,var(--bg)_60%,transparent)]"
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="verdict-accepted-card relative flex flex-col items-center gap-2 rounded-xl border-[2.5px] p-6 pt-8 shadow-card"
                >
                  <button
                    type="button"
                    onClick={() => setAcceptedCardOpen(false)}
                    aria-label={tA11y("close")}
                    className="absolute right-2 top-2 rounded-md p-1 text-text-3 transition-colors hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    <X size={16} weight="bold" aria-hidden="true" />
                  </button>
                  <CheckCircle
                    size={32}
                    weight="duotone"
                    className="text-success"
                    aria-hidden="true"
                  />
                  <p className="font-display text-lg font-black">
                    {t("verdictAccepted")}
                  </p>
                  <p className="text-sm text-success">
                    {t("xpEarned", { amount: earnedXp ?? xpReward })}
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Editor/output resizer — lg+ only; below lg the panels stack in
            natural flow instead. */}
        <div
          className="lg:group hidden h-1.5 shrink-0 cursor-row-resize border-y border-border transition-colors [background:var(--resizer-bg)] hover:[background:var(--primary-dim)] lg:relative lg:block"
          onMouseDown={handleResizeStart}
          role="separator"
          aria-orientation="horizontal"
          aria-label={tA11y("resizeOutputPanel")}
          tabIndex={0}
        >
          <div className="absolute left-1/2 top-1/2 h-0.5 w-8 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors [background:var(--resizer-handle)] group-hover:[background:var(--primary)]" />
        </div>

        {/* Struggling encouragement + stuck-nudge — supportive, non-blocking
            banner after ≥3 consecutive failed runs (LX-B11 / F11, R10). When the
            challenge ships authored hints (LX-C4) the banner also reveals them
            one at a time in-editor; while the AI pane is suppressed (LX-C1/F18)
            the copy points at hints only, never the tutor. role="status" is a
            polite live region, so a newly revealed hint is announced without
            stealing focus. */}
        {nudgeVisible && (
          <div
            role="status"
            className="order-3 flex shrink-0 flex-col gap-2 border-t border-border bg-card px-3 py-2 lg:order-none"
          >
            <div className="flex items-center gap-2">
              <Lightbulb
                size={18}
                weight="duotone"
                className="shrink-0 text-accent"
                aria-hidden="true"
              />
              <p className="flex-1 text-xs text-text-3">
                <span className="font-bold text-text">
                  {t("encouragementTitle")}
                </span>{" "}
                {aiSuppressed
                  ? hasHints
                    ? t("encouragementBodyHintsOnly")
                    : t("encouragementBodyNeutral")
                  : t("encouragementBody")}
              </p>
              <button
                onClick={() => setEncouragementDismissed(true)}
                className="shrink-0 text-text-3 transition-colors hover:text-text"
                aria-label={tA11y("dismiss")}
              >
                <X size={14} weight="bold" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        {/* Output panel */}
        <div
          ref={outputPanelRef}
          className="order-3 shrink-0 max-lg:scroll-mt-28 lg:order-none"
          style={{ height: panelHeight, minHeight: 88 }}
        >
          <OutputPanel
            executionResult={challengeState.executionResult}
            tests={tests}
            isRunning={challengeState.status === "running"}
            runningLabel={
              language === "rust"
                ? t(
                    buildType === "buildable"
                      ? "buildingProgram"
                      : "compilingRust"
                  )
                : undefined
            }
            onClear={handleClearOutput}
            serviceFailure={serviceFailure}
            onRetryBuild={handleRetryBuild}
            onSignIn={openSignIn}
            onSelectMarker={handleSelectMarker}
            onExplainError={
              canExplainError && buildOutput ? handleExplainError : undefined
            }
            explainErrorDisabled={isComplete || !tutorAvailable}
            className="h-full rounded-none border-0"
          />
        </div>
      </div>
      {/* Mounted only while open: the sign-in stack stays out of the editor. */}
      {signInOpen && <AuthModal open onOpenChange={setSignInOpen} />}
    </div>
  );
}
