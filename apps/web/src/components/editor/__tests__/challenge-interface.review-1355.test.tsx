// @vitest-environment jsdom
// The #1355 review's probes, kept as tests. The last verdict decides what the
// AI Partner offers: Clear and a run without a verdict keep a pass, a Reset
// drops a result that it overtook. One always-mounted status region speaks.
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { TestCase } from "@superteam-lms/types";
import { resetAnalyticsEventDedupeForTests } from "@/lib/analytics/events";
import messages from "@/messages/en.json";
import { ChallengeInterface } from "../challenge-interface";

type Snap = { passed: boolean; failed: boolean; mark: string };
const h = vi.hoisted(() => ({
  buildProgram: vi.fn(),
  snaps: [] as { passed: boolean; failed: boolean; mark: string }[],
  mark: "init",
}));

vi.mock("@/lib/build-server/client", () => ({ buildProgram: h.buildProgram }));
vi.mock("@superteam-lms/deploy", () => ({ setCachedBinary: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("../code-editor", async () => {
  const React = await import("react");
  return {
    CodeEditor: React.forwardRef(function MockCodeEditor() {
      return React.createElement("textarea", { "data-testid": "editor" });
    }),
    resetEditorStorage: vi.fn(),
  };
});
vi.mock("../ai-partner/ai-partner-pane", () => ({
  AiPartnerPane: (props: {
    solutionPassed?: boolean;
    hasFailedRun?: boolean;
  }) => {
    h.snaps.push({
      passed: props.solutionPassed === true,
      failed: props.hasFailedRun === true,
      mark: h.mark,
    });
    return null;
  },
}));

const BUILDING = messages.lesson.buildingProgram;
const PASSED = messages.lesson.testsPassed;
const UNAVAILABLE = messages.lesson.buildUnavailable;
const tests: TestCase[] = [
  {
    id: "t1",
    description: "Program compiles successfully",
    input: "",
    expectedOutput: "true",
  },
];
const compileError = {
  success: false,
  stderr: "error[E0425]: cannot find value `x`",
  uuid: null,
};
const compiled = { success: true, stderr: "", uuid: "u1" };
const unavailable = {
  success: false,
  stderr: "",
  uuid: null,
  error: "Build server returned an error",
  kind: "unavailable" as const,
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
function renderChallenge() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <ChallengeInterface
        lessonId="lesson-1"
        courseId="course-1"
        courseSlug="anchor-101"
        lessonSlug="first-build"
        initialCode={'declare_id!("Fg6");\n'}
        language="rust"
        buildType="buildable"
        tests={tests}
        hints={[]}
        xpReward={50}
      />
    </NextIntlClientProvider>
  );
}
const buildButton = () => screen.getByRole("button", { name: "Build" });
const shown = () => screen.queryAllByText(BUILDING).length > 0;
const srRegion = () =>
  screen.getAllByRole("status").find((el) => el.className.includes("sr-only"))!;
const propose = (s: Snap) => s.failed && !s.passed;

async function build<T>(answer: Promise<T>) {
  const calls = h.buildProgram.mock.calls.length;
  h.buildProgram.mockReturnValueOnce(answer);
  await waitFor(() => expect(buildButton()).not.toBeDisabled());
  fireEvent.click(buildButton());
  await waitFor(() => expect(h.buildProgram).toHaveBeenCalledTimes(calls + 1));
}
async function settle() {
  await waitFor(() => expect(shown()).toBe(false));
  await waitFor(() => expect(buildButton()).not.toBeDisabled());
}
async function failThenPass() {
  await build(Promise.resolve(compileError));
  await settle();
  await build(Promise.resolve(compiled));
  await settle();
  await waitFor(() => expect(h.snaps.at(-1)?.passed).toBe(true));
  expect(h.snaps.at(-1)?.failed).toBe(true);
}

beforeEach(() => {
  h.buildProgram.mockReset();
  h.snaps.length = 0;
  h.mark = "init";
  resetAnalyticsEventDedupeForTests();
});

describe("ChallengeInterface: the #1355 review probes", () => {
  it("P1 fail, pass, re-run: no render offers Propose or hides Review in flight", async () => {
    renderChallenge();
    await failThenPass();
    h.mark = "rerun";
    const answer = deferred<typeof compiled>();
    await build(answer.promise);
    await waitFor(() => expect(shown()).toBe(true));
    answer.resolve(compiled);
    await settle();
    const inRerun = h.snaps.filter((s) => s.mark === "rerun");
    expect(inRerun.length).toBeGreaterThan(0);
    expect(inRerun.filter(propose)).toEqual([]);
    expect(inRerun.every((s) => s.passed)).toBe(true);
  });

  it("P2 fail, pass, re-run fails: Propose comes back after the failed result", async () => {
    renderChallenge();
    await failThenPass();
    await build(Promise.resolve(compileError));
    await settle();
    await waitFor(() => expect(h.snaps.at(-1)?.passed).toBe(false));
    expect(propose(h.snaps.at(-1)!)).toBe(true);
  });

  it("P3 fail, pass, re-run with no verdict: still passed (Review kept)", async () => {
    renderChallenge();
    await failThenPass();
    h.mark = "nv";
    await build(Promise.resolve(unavailable));
    await settle();
    const nv = h.snaps.filter((s) => s.mark === "nv");
    expect(nv.length).toBeGreaterThan(0);
    expect(nv.filter(propose)).toEqual([]);
    expect(h.snaps.at(-1)?.passed).toBe(true);
    // The region says there was no verdict, not the earlier pass.
    expect(srRegion().textContent).toBe(UNAVAILABLE);
  });

  it("P4 fail, pass, then Clear while idle: Review stays", async () => {
    renderChallenge();
    await failThenPass();
    fireEvent.click(
      screen.getByRole("button", { name: messages.a11y.clearOutput })
    );
    expect(h.snaps.at(-1)?.passed).toBe(true);
    expect(propose(h.snaps.at(-1)!)).toBe(false);
  });

  it("P5 fail, pass, re-run, Clear mid-build: no Propose during the build", async () => {
    renderChallenge();
    await failThenPass();
    const answer = deferred<typeof compiled>();
    await build(answer.promise);
    await waitFor(() => expect(shown()).toBe(true));
    h.mark = "cleared";
    fireEvent.click(
      screen.getByRole("button", { name: messages.a11y.clearOutput })
    );
    expect(shown()).toBe(true);
    expect(srRegion().textContent).toBe(BUILDING);
    const c = h.snaps.filter((s) => s.mark === "cleared");
    expect(c.length).toBeGreaterThan(0);
    expect(c.filter(propose)).toEqual([]);
    answer.resolve(compiled);
    await settle();
    expect(h.snaps.at(-1)?.passed).toBe(true);
  });

  it("P6 Clear mid-build, then no verdict: label clears, notice shows", async () => {
    renderChallenge();
    const answer = deferred<typeof unavailable>();
    await build(answer.promise);
    await waitFor(() => expect(shown()).toBe(true));
    fireEvent.click(
      screen.getByRole("button", { name: messages.a11y.clearOutput })
    );
    expect(shown()).toBe(true);
    answer.resolve(unavailable);
    await settle();
    expect(
      within(screen.getByRole("tabpanel")).getByText(/unavailable right now/)
    ).toBeInTheDocument();
  });

  it("P7 Reset mid-build, then a thrown error: label clears", async () => {
    renderChallenge();
    const answer = deferred<typeof compiled>();
    await build(answer.promise);
    await waitFor(() => expect(shown()).toBe(true));
    fireEvent.click(screen.getByLabelText("Reset Code"));
    expect(shown()).toBe(true);
    expect(srRegion().textContent).toBe(BUILDING);
    answer.reject(new Error("boom"));
    await settle();
  });

  it("P8 Reset mid-build, then a pass for the old code: the result is dropped", async () => {
    renderChallenge();
    await failThenPass();
    const answer = deferred<typeof compiled>();
    await build(answer.promise);
    await waitFor(() => expect(shown()).toBe(true));
    fireEvent.click(screen.getByLabelText("Reset Code"));
    answer.resolve(compiled);
    await settle();
    expect(h.snaps.at(-1)?.passed).toBe(false);
    expect(srRegion().textContent).not.toBe(PASSED);
  });

  it("P9 the sr-only status region is one node from mount, empty first", async () => {
    renderChallenge();
    const region = srRegion();
    expect(region.textContent).toBe("");
    const answer = deferred<typeof compiled>();
    await build(answer.promise);
    await waitFor(() => expect(srRegion().textContent).toBe(BUILDING));
    expect(srRegion()).toBe(region);
    // The visible label is hidden from screen readers, so it is said once.
    const visible = screen
      .getAllByText(BUILDING)
      .filter((el) => !el.className.includes("sr-only"));
    expect(
      visible.every((el) => el.closest('[aria-hidden="true"]') !== null)
    ).toBe(true);
    expect(
      screen
        .getAllByRole("status")
        .filter((el) => el.textContent?.includes(BUILDING))
    ).toHaveLength(1);
    answer.resolve(compiled);
    await settle();
    await waitFor(() => expect(srRegion().textContent).toBe(PASSED));
    expect(srRegion()).toBe(region);
  });

  it("P10 no-verdict notice: only the always-mounted region speaks it", async () => {
    renderChallenge();
    await build(Promise.resolve(compiled));
    await settle();
    await build(Promise.resolve(unavailable));
    await settle();
    const speaking = screen
      .getAllByRole("status")
      .filter((el) => el.textContent?.includes(UNAVAILABLE));
    expect(speaking).toEqual([srRegion()]);
  });
});
