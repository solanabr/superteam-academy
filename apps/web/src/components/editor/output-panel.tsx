"use client";

import { useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import {
  CaretDown,
  CheckCircle,
  Robot,
  XCircle,
  Warning,
} from "@phosphor-icons/react";
import type { BuildServiceFailure } from "@/lib/build-server/failure";
import { cn } from "@/lib/utils";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { errorRowText, listedErrors as listedErrorsOf } from "./build-output";
import type { OutputPanelProps, TestResult } from "./types";

const SERVICE_FAILURE_KEYS = {
  unavailable: "buildUnavailable",
  busy: "buildBusy",
  timeout: "buildTimeout",
  session: "buildSessionExpired",
} as const satisfies Record<BuildServiceFailure, string>;

/** Max characters of captured stdout/stderr rendered in the Output tab. */
const OUTPUT_CAP_CHARS = 10_000;

function capOutput(text: string): { text: string; truncated: boolean } {
  return text.length > OUTPUT_CAP_CHARS
    ? { text: text.slice(0, OUTPUT_CAP_CHARS), truncated: true }
    : { text, truncated: false };
}

function TestResultRow({
  result,
  index,
  expanded,
  onToggle,
}: {
  result: TestResult;
  index: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations("lesson");
  const detailId = `test-result-detail-${index}`;

  // Degenerate rows — Rust compile failures and build-server compilation
  // checks (parseRustTestResults / runBuildChallenge) — can carry empty
  // input/expectedOutput and multi-line compiler dumps in actualOutput.
  // Omit the test-code pane when there is no test code, and render the
  // message in a wrapping, scroll-capped <pre> so no shape breaks layout.
  const input = result.testCase.input.trim();
  const expectedOutput = result.testCase.expectedOutput.trim();
  const hasTestCode = input.length > 0 || expectedOutput.length > 0;
  const message = result.actualOutput.trim();

  // Teacher-authored per-test explanation (#575, LX-C3). Rendered only on a
  // failing case that carries one; absent → exactly today's display. Authored,
  // never LLM-generated (F17).
  const failureMessage = !result.passed
    ? result.testCase.failureMessage?.trim()
    : undefined;

  return (
    <div
      className={cn(
        "rounded-md border",
        result.passed
          ? "[background:var(--success-bg)] [border-color:var(--success-border)]"
          : "[background:var(--danger-light)] [border-color:var(--danger-border)]"
      )}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={detailId}
        className="flex w-full items-center gap-2 rounded-md p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {result.passed ? (
          <CheckCircle
            size={16}
            weight="duotone"
            className="shrink-0 text-success"
            aria-hidden="true"
          />
        ) : (
          <XCircle
            size={16}
            weight="duotone"
            className="shrink-0 text-danger"
            aria-hidden="true"
          />
        )}
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {result.testCase.description}
        </span>
        <span
          className={cn(
            "shrink-0 text-xs font-semibold",
            result.passed ? "text-success" : "text-danger"
          )}
        >
          {result.passed ? t("passed") : t("failed")}
        </span>
        <CaretDown
          size={14}
          weight="bold"
          className={cn(
            "shrink-0 text-text-3 transition-transform",
            expanded && "rotate-180"
          )}
          aria-hidden="true"
        />
        <span className="sr-only">
          {expanded ? t("hideTestDetails") : t("showTestDetails")}
        </span>
      </button>
      <div id={detailId} hidden={!expanded}>
        {failureMessage && (
          <div className="mx-3 mb-3 ml-9 rounded-md border p-3 [background:var(--danger-light)] [border-color:var(--danger-border)]">
            <div className="mb-1 text-xs font-semibold text-danger">
              {t("whyThisFailed")}
            </div>
            <p className="text-xs leading-relaxed text-text">
              {failureMessage}
            </p>
          </div>
        )}
        <div
          className={cn(
            "grid gap-3 px-3 pb-3 pl-9 text-xs",
            hasTestCode && "sm:grid-cols-2"
          )}
        >
          {hasTestCode && (
            <div className="min-w-0 space-y-1">
              <div className="font-medium text-text-3">{t("testCode")}</div>
              {input.length > 0 && (
                <div className="flex min-w-0 gap-2">
                  <span className="shrink-0 font-medium text-text-3">
                    {t("input")}:
                  </span>
                  <code className="min-w-0 whitespace-pre-wrap break-words rounded bg-subtle px-1.5 py-0.5 font-mono">
                    {input}
                  </code>
                </div>
              )}
              {expectedOutput.length > 0 && (
                <div className="flex min-w-0 gap-2">
                  <span className="shrink-0 font-medium text-text-3">
                    {t("expected")}:
                  </span>
                  <code className="min-w-0 whitespace-pre-wrap break-words rounded bg-subtle px-1.5 py-0.5 font-mono text-success">
                    {expectedOutput}
                  </code>
                </div>
              )}
            </div>
          )}
          <div className="min-w-0 space-y-1">
            <div className="font-medium text-text-3">{t("testMessage")}</div>
            {message.length > 0 && (
              <pre
                className={cn(
                  "max-h-40 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded bg-subtle px-1.5 py-0.5 font-mono",
                  result.passed ? "text-success" : "text-danger"
                )}
              >
                {message}
              </pre>
            )}
            {result.error && (
              <pre className="max-h-40 min-w-0 overflow-auto whitespace-pre-wrap break-words font-mono text-danger">
                {result.error}
              </pre>
            )}
            {message.length === 0 && !result.error && (
              <span className="text-text-3">&mdash;</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function OutputPanel({
  executionResult,
  isRunning,
  onClear,
  tests,
  serviceFailure,
  onRetryBuild,
  onSignIn,
  onSelectMarker,
  runningLabel,
  onExplainError,
  explainErrorDisabled = false,
  className,
}: OutputPanelProps) {
  const t = useTranslations("lesson");
  const tCommon = useTranslations("common");
  const tA11y = useTranslations("a11y");

  const [activeTab, setActiveTab] = useState<string>("output");
  const [expandedRows, setExpandedRows] = useState<ReadonlySet<number>>(
    () => new Set()
  );

  const logId = useId();
  const [logOpen, setLogOpen] = useState(false);
  // Each result starts with the compiler log closed.
  useEffect(() => setLogOpen(false), [executionResult]);

  const testResults = executionResult?.testResults;

  useEffect(() => {
    if (!testResults || testResults.length === 0) {
      setExpandedRows(new Set());
      return;
    }
    const firstFailure = testResults.findIndex((r) => !r.passed);
    if (firstFailure === -1) {
      setExpandedRows(new Set());
      return;
    }
    // On run-result arrival with a failure: auto-expand exactly the first
    // failing test and surface the Tests tab (Exercism convention). Only the
    // tab *selection* changes — DOM focus is never moved, so a user typing
    // in the editor is not interrupted.
    setExpandedRows(new Set([firstFailure]));
    setActiveTab("tests");
  }, [testResults]);

  // The notice lives in the Output tab, so a learner looking at an earlier
  // run's test rows would miss it. Tab selection only, as above.
  useEffect(() => {
    if (serviceFailure) setActiveTab("output");
  }, [serviceFailure]);

  // The in-flight message lives in the Output tab too. Tab selection only.
  useEffect(() => {
    if (isRunning) setActiveTab("output");
  }, [isRunning]);

  const toggleRow = (index: number): void => {
    setExpandedRows((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  };

  const hasSpec = Boolean(tests && tests.length > 0);
  const hasTestResults = Boolean(testResults && testResults.length > 0);
  const passedCount = testResults?.filter((r) => r.passed).length ?? 0;
  const totalCount = testResults?.length ?? 0;
  const allPassed = passedCount === totalCount && totalCount > 0;

  // A failed build whose errors have a place in the editor leads with those
  // and keeps the compiler log behind a toggle. Any other result shows its
  // error text directly.
  const listedErrors = listedErrorsOf(executionResult);

  const cappedError = executionResult?.error
    ? capOutput(executionResult.error)
    : null;
  const cappedOutput = executionResult?.output
    ? capOutput(executionResult.output)
    : null;

  return (
    <div
      className={cn(
        "flex h-full flex-col overflow-hidden rounded-md border bg-card",
        className
      )}
    >
      {/* Always mounted, so screen readers hear each message when it arrives:
          the run in flight, then its result. A run without a verdict says so,
          not the verdict of an earlier run. */}
      <div role="status" className="sr-only">
        {isRunning
          ? (runningLabel ?? `${t("runCode")}...`)
          : serviceFailure
            ? t(SERVICE_FAILURE_KEYS[serviceFailure])
            : hasTestResults
              ? allPassed
                ? t("testsPassed")
                : t("testsFailed")
              : null}
      </div>
      <Tabs
        value={activeTab}
        onValueChange={setActiveTab}
        className="flex h-full flex-col"
      >
        <div className="flex items-center justify-between border-b border-border px-3 py-1">
          <TabsList className="h-8 bg-transparent p-0">
            <TabsTrigger
              value="output"
              className="h-7 rounded-sm px-2 text-xs data-[state=active]:[background:var(--input)]"
            >
              {t("output")}
            </TabsTrigger>
            <TabsTrigger
              value="tests"
              className="h-7 rounded-sm px-2 text-xs data-[state=active]:[background:var(--input)]"
            >
              {t("testCases")}
              {hasTestResults && (
                <span
                  className={cn(
                    "ml-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold",
                    allPassed
                      ? "text-success [background:var(--success-light)]"
                      : "text-danger [background:var(--danger-light)]"
                  )}
                >
                  {passedCount}/{totalCount}
                </span>
              )}
            </TabsTrigger>
          </TabsList>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={onClear}
            aria-label={tA11y("clearOutput")}
          >
            {t("clearOutput")}
          </Button>
        </div>

        <TabsContent value="output" className="m-0 flex-1 overflow-auto p-3">
          {isRunning ? (
            <div
              aria-hidden="true"
              className="flex items-center gap-2 text-sm text-text-3"
            >
              <div className="h-3 w-3 animate-spin rounded-full border-2 border-primary border-t-transparent" />
              {runningLabel ?? `${t("runCode")}...`}
            </div>
          ) : serviceFailure ? (
            /* The build gave no verdict. Neutral, not the danger treatment of
               a failed run: nothing here is about the learner's code. Any
               earlier run's rows stay as they were in the Tests tab. The
               status region above announces it. */
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-border p-3 [background:var(--input)]">
              <Warning
                size={16}
                weight="duotone"
                className="shrink-0 text-accent"
                aria-hidden="true"
              />
              <p className="min-w-0 flex-1 text-sm text-text">
                {t(SERVICE_FAILURE_KEYS[serviceFailure])}
              </p>
              {serviceFailure === "session"
                ? // A retry would be refused again: signing in is the fix.
                  onSignIn && (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="shrink-0"
                      onClick={onSignIn}
                    >
                      {tCommon("signIn")}
                    </Button>
                  )
                : onRetryBuild && (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="shrink-0"
                      onClick={onRetryBuild}
                    >
                      {tCommon("retry")}
                    </Button>
                  )}
            </div>
          ) : executionResult ? (
            <div className="space-y-2">
              {listedErrors.length > 0 && (
                /* The compiler's messages are text from the learner's own
                   build: rendered as text nodes, never as markup. */
                <ul aria-label={t("compilerErrors")} className="space-y-1">
                  {listedErrors.map((marker, index) => (
                    <li key={`${marker.line}:${marker.column}:${index}`}>
                      <button
                        type="button"
                        onClick={() => onSelectMarker?.(marker)}
                        className="flex w-full items-start gap-2 rounded-md border p-2 text-left font-mono text-xs text-danger [background:var(--danger-light)] [border-color:var(--danger-border)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <XCircle
                          size={14}
                          weight="duotone"
                          className="mt-0.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="min-w-0 break-words">
                          {errorRowText(t, marker)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {onExplainError && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="gap-1.5"
                  onClick={onExplainError}
                  disabled={explainErrorDisabled}
                >
                  <Robot size={14} weight="duotone" aria-hidden="true" />
                  {t("explainError")}
                </Button>
              )}
              {cappedError && listedErrors.length > 0 && (
                <button
                  type="button"
                  onClick={() => setLogOpen((open) => !open)}
                  aria-expanded={logOpen}
                  aria-controls={logId}
                  className="flex items-center gap-1 rounded-sm text-xs font-medium text-text-3 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <CaretDown
                    size={12}
                    weight="bold"
                    className={cn(
                      "shrink-0 transition-transform motion-reduce:transition-none",
                      logOpen && "rotate-180"
                    )}
                    aria-hidden="true"
                  />
                  {logOpen ? t("hideCompilerLog") : t("showCompilerLog")}
                </button>
              )}
              {cappedError && (
                /* `hidden` sits on a wrapper with no display class of its own:
                   a `flex` class on the same element would keep it visible. */
                <div
                  id={listedErrors.length > 0 ? logId : undefined}
                  hidden={listedErrors.length > 0 && !logOpen}
                >
                  <div className="flex items-start gap-2 rounded-md border p-3 [background:var(--danger-light)] [border-color:var(--danger-border)]">
                    <Warning
                      size={16}
                      weight="duotone"
                      className="mt-0.5 shrink-0 text-danger"
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <pre className="whitespace-pre-wrap break-words font-mono text-xs text-danger">
                        {cappedError.text}
                      </pre>
                      {cappedError.truncated && (
                        <p className="text-xs text-text-3">
                          {t("outputTruncated", { limit: OUTPUT_CAP_CHARS })}
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              )}
              {cappedOutput && (
                <>
                  <pre className="whitespace-pre-wrap break-words font-mono text-xs text-text">
                    {cappedOutput.text}
                  </pre>
                  {cappedOutput.truncated && (
                    <p className="text-xs text-text-3">
                      {t("outputTruncated", { limit: OUTPUT_CAP_CHARS })}
                    </p>
                  )}
                </>
              )}
              {!cappedError && !cappedOutput && (
                <p className="text-sm text-text-3">{t("noOutput")}</p>
              )}
            </div>
          ) : (
            <p className="text-sm text-text-3">{t("runCodePrompt")}</p>
          )}
        </TabsContent>

        <TabsContent value="tests" className="m-0 flex-1 overflow-auto p-3">
          {hasTestResults ? (
            <div className="space-y-2">
              {allPassed && (
                <div className="mb-3 flex items-center gap-2 rounded-md border p-3 [background:var(--success-bg)] [border-color:var(--success-border)]">
                  <CheckCircle
                    size={20}
                    weight="duotone"
                    className="text-success"
                    aria-hidden="true"
                  />
                  <span className="text-sm font-semibold text-success">
                    {t("testsPassed")}
                  </span>
                </div>
              )}
              {testResults?.map((result, index) => (
                <TestResultRow
                  key={`${result.testCase.id}-${index}`}
                  result={result}
                  index={index}
                  expanded={expandedRows.has(index)}
                  onToggle={() => toggleRow(index)}
                />
              ))}
            </div>
          ) : hasSpec ? (
            /* Pre-run the tab carries the authored spec (#942: the old
               Examples tab merged here) — the open-book contract stays
               visible in the same rows that will grade it. */
            <div className="space-y-1.5">
              {tests?.map((tc) => (
                <div
                  key={tc.id}
                  className="rounded-md border border-border p-2 text-xs [background:var(--input)]"
                >
                  <span className="font-medium">{tc.description}</span>
                  <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 font-mono text-text-3">
                    <span className="min-w-0 break-words">
                      {t("input")}: <code>{tc.input}</code>
                    </span>
                    <span className="min-w-0 break-words">
                      {t("expected")}: <code>{tc.expectedOutput}</code>
                    </span>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-text-3">{t("testCasesPrompt")}</p>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
