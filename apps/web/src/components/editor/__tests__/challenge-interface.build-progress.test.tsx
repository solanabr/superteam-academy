// @vitest-environment jsdom
// While a build is in flight, the Output tab says so ("Building Solana
// program..."), and every way the build can end clears that message: a
// verdict (pass or fail), no verdict (service unavailable), and a thrown error.
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  act,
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

const h = vi.hoisted(() => ({
  buildProgram: vi.fn(),
  solutionPassed: [] as boolean[],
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
  AiPartnerPane: (props: { solutionPassed?: boolean }) => {
    h.solutionPassed.push(props.solutionPassed === true);
    return null;
  },
}));

const BUILDING = messages.lesson.buildingProgram;
const PLACEHOLDER = messages.lesson.runCodePrompt;
const UNAVAILABLE_COPY =
  "The build service is unavailable right now. This isn't your code.";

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
  stderr: "error[E0425]: cannot find value `x` in this scope",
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

/** A build answer the test releases by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function challenge(
  overrides: Partial<Parameters<typeof ChallengeInterface>[0]> = {}
) {
  return (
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
        {...overrides}
      />
    </NextIntlClientProvider>
  );
}

function renderChallenge(
  overrides: Partial<Parameters<typeof ChallengeInterface>[0]> = {}
) {
  return render(challenge(overrides));
}

const buildButton = () => screen.getByRole("button", { name: "Build" });
const shown = () => screen.queryAllByText(BUILDING).length > 0;
const announced = () =>
  screen
    .getAllByRole("status")
    .map((el) => el.textContent)
    .find((text) => text === BUILDING) ?? null;
// The Submit button also shows the XP reward in its name.
const SUBMIT = new RegExp(`^${messages.lesson.submitSolution}`);
const outputTab = () => screen.getByRole("tab", { name: /^output$/i });
const testsTab = () => screen.getByRole("tab", { name: /test cases/i });
// The notice as the Output tab shows it. The status region outside the tabs
// repeats its text for screen readers.
const notice = () =>
  within(screen.getByRole("tabpanel")).queryByText(UNAVAILABLE_COPY);

/** Click Build and wait until the build request is in flight. */
// Waits for this click's own call: the runner defers it a tick, so a
// count check that an earlier build already met lets it leak into the
// next test.
async function startBuild<T>(answer: Promise<T>) {
  const calls = h.buildProgram.mock.calls.length;
  h.buildProgram.mockReturnValueOnce(answer);
  await waitFor(() => expect(buildButton()).not.toBeDisabled());
  fireEvent.click(buildButton());
  await waitFor(() => expect(h.buildProgram).toHaveBeenCalledTimes(calls + 1));
}

beforeEach(() => {
  h.buildProgram.mockReset();
  h.solutionPassed.length = 0;
  resetAnalyticsEventDedupeForTests();
});

describe("ChallengeInterface: build in flight", () => {
  it("says the program is building, in place of the placeholder", async () => {
    const answer = deferred<typeof compiled>();
    renderChallenge();
    expect(screen.getByText(PLACEHOLDER)).toBeInTheDocument();

    await startBuild(answer.promise);

    await waitFor(() => expect(shown()).toBe(true));
    // Screen readers hear it from the panel's always-mounted status region.
    expect(announced()).toBe(BUILDING);
    expect(screen.queryByText(PLACEHOLDER)).not.toBeInTheDocument();
    // The Build button keeps its own spinner and stays locked.
    expect(buildButton()).toBeDisabled();

    answer.resolve(compiled);
    await waitFor(() => expect(shown()).toBe(false));
  });

  it.each([
    ["a failed build", () => Promise.resolve(compileError)],
    ["a passing build", () => Promise.resolve(compiled)],
    ["no verdict", () => Promise.resolve(unavailable)],
    ["a thrown error", () => Promise.reject(new Error("network down"))],
  ])(
    "clears the message after %s",
    async (_label: string, answer: () => Promise<unknown>) => {
      const gate = deferred<void>();
      renderChallenge();

      await startBuild(gate.promise.then(answer));
      await waitFor(() => expect(shown()).toBe(true));

      gate.resolve();
      await waitFor(() => expect(shown()).toBe(false));
      await waitFor(() => expect(buildButton()).not.toBeDisabled());
    }
  );

  it("keeps the no-verdict notice after the message clears", async () => {
    const answer = deferred<typeof unavailable>();
    renderChallenge();

    await startBuild(answer.promise);
    await waitFor(() => expect(shown()).toBe(true));
    answer.resolve(unavailable);

    await waitFor(() => expect(notice()).toBeInTheDocument());
    expect(shown()).toBe(false);
  });

  it("brings the Output tab forward when a build starts", async () => {
    renderChallenge();
    // A failed first build surfaces the Test Cases tab.
    await startBuild(Promise.resolve(compileError));
    await waitFor(() =>
      expect(testsTab()).toHaveAttribute("aria-selected", "true")
    );
    await waitFor(() => expect(buildButton()).not.toBeDisabled());

    const answer = deferred<typeof compiled>();
    await startBuild(answer.promise);

    await waitFor(() =>
      expect(outputTab()).toHaveAttribute("aria-selected", "true")
    );
    expect(shown()).toBe(true);
    answer.resolve(compiled);
    await waitFor(() => expect(shown()).toBe(false));
  });
});

describe("ChallengeInterface: build in flight, follow-ups", () => {
  it("keeps a passing solution passed for the AI Partner during a re-run", async () => {
    renderChallenge();
    await startBuild(Promise.resolve(compiled));
    await waitFor(() => expect(testsTab()).toHaveTextContent("1/1"), {
      timeout: 5000,
    });
    await waitFor(() => expect(h.solutionPassed.at(-1)).toBe(true));
    await waitFor(() => expect(buildButton()).not.toBeDisabled());

    const answer = deferred<typeof compiled>();
    h.buildProgram.mockReturnValueOnce(answer.promise);
    fireEvent.click(buildButton());
    await waitFor(() => expect(shown()).toBe(true));
    // In flight: the last result still decides, so Review stays and Propose
    // (a billed turn) does not come back.
    expect(h.solutionPassed.at(-1)).toBe(true);
    answer.resolve(compiled);
    await waitFor(() => expect(shown()).toBe(false));
  });

  it("keeps the message through Clear while the build still runs", async () => {
    const answer = deferred<typeof compileError>();
    renderChallenge();
    await startBuild(answer.promise);
    await waitFor(() => expect(shown()).toBe(true));

    fireEvent.click(
      screen.getByRole("button", { name: messages.a11y.clearOutput })
    );
    expect(shown()).toBe(true);

    answer.resolve(compileError);
    await waitFor(() => expect(shown()).toBe(false));
  });

  it("keeps the message through Reset while the build still runs", async () => {
    const answer = deferred<typeof compileError>();
    renderChallenge();
    await startBuild(answer.promise);
    await waitFor(() => expect(shown()).toBe(true));

    fireEvent.click(screen.getByLabelText("Reset Code"));
    expect(shown()).toBe(true);

    answer.resolve(compileError);
    await waitFor(() => expect(shown()).toBe(false));
  });

  it("drops the result of a build that a Reset overtook", async () => {
    renderChallenge();
    const answer = deferred<typeof compiled>();
    await startBuild(answer.promise);
    await waitFor(() => expect(shown()).toBe(true));

    fireEvent.click(screen.getByLabelText("Reset Code"));
    answer.resolve(compiled);
    await waitFor(() => expect(shown()).toBe(false));
    await waitFor(() => expect(buildButton()).not.toBeDisabled());

    // The late pass is about code that is gone: no count, no pass, no Review
    // for the AI Partner, no Submit.
    expect(testsTab()).not.toHaveTextContent("1/1");
    expect(screen.queryAllByText(messages.lesson.testsPassed)).toHaveLength(0);
    expect(h.solutionPassed.at(-1)).toBe(false);
    expect(
      screen.queryByRole("button", { name: SUBMIT })
    ).not.toBeInTheDocument();
  });

  it("withdraws Submit when Reset follows a pass", async () => {
    renderChallenge();
    await startBuild(Promise.resolve(compiled));
    expect(
      await screen.findByRole("button", { name: SUBMIT }, { timeout: 5000 })
    ).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Reset Code"));
    expect(
      screen.queryByRole("button", { name: SUBMIT })
    ).not.toBeInTheDocument();
  });

  it("disables Submit, without hiding it, while a re-run of a pass is in flight", async () => {
    renderChallenge();
    await startBuild(Promise.resolve(compiled));
    const submit = await screen.findByRole(
      "button",
      { name: SUBMIT },
      { timeout: 5000 }
    );
    await waitFor(() => expect(submit).not.toBeDisabled());

    const answer = deferred<typeof compiled>();
    await startBuild(answer.promise);
    await waitFor(() => expect(shown()).toBe(true));
    // The same button stays in place, so the toolbar doesn't shift.
    expect(screen.getByRole("button", { name: SUBMIT })).toBe(submit);
    expect(submit).toBeDisabled();

    answer.resolve(compiled);
    await waitFor(() => expect(shown()).toBe(false));
    await waitFor(() => expect(submit).not.toBeDisabled());
    expect(screen.getByRole("button", { name: SUBMIT })).toBe(submit);
  });

  it("ignores the deploy card's Submit while a build is in flight", async () => {
    const onComplete = vi.fn();
    const askSubmit = () =>
      act(() => {
        window.dispatchEvent(
          new CustomEvent("superteam:request-submit", {
            detail: { lessonId: "lesson-1" },
          })
        );
      });
    renderChallenge({ isDeployable: true, isEnrolled: true, onComplete });
    const answer = deferred<typeof compiled>();
    await startBuild(answer.promise);
    await waitFor(() => expect(shown()).toBe(true));

    askSubmit();
    expect(onComplete).not.toHaveBeenCalled();

    answer.resolve(compiled);
    await waitFor(() => expect(shown()).toBe(false));
    askSubmit();
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("holds a pending submit while a build runs, then completes it once", async () => {
    const onComplete = vi.fn();
    const view = renderChallenge({ isEnrolled: false, onComplete });
    await startBuild(Promise.resolve(compiled));
    fireEvent.click(
      await screen.findByRole("button", { name: SUBMIT }, { timeout: 5000 })
    );
    expect(onComplete).not.toHaveBeenCalled();

    const answer = deferred<typeof compiled>();
    await startBuild(answer.promise);
    await waitFor(() => expect(shown()).toBe(true));
    // Enrolment lands while the build runs: nothing completes yet.
    view.rerender(challenge({ isEnrolled: true, onComplete }));
    expect(onComplete).not.toHaveBeenCalled();

    answer.resolve(compiled);
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(shown()).toBe(false));
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("tells the deploy card when a build starts and ends", async () => {
    const states: boolean[] = [];
    const listener = (e: Event) =>
      states.push((e as CustomEvent<{ running: boolean }>).detail.running);
    window.addEventListener("superteam:run-state", listener);
    try {
      renderChallenge({ isDeployable: true });
      const answer = deferred<typeof compiled>();
      await startBuild(answer.promise);
      await waitFor(() => expect(states.at(-1)).toBe(true));
      answer.resolve(compiled);
      await waitFor(() => expect(states.at(-1)).toBe(false));
    } finally {
      window.removeEventListener("superteam:run-state", listener);
    }
  });

  it("withdraws Submit when a re-run after a pass throws", async () => {
    renderChallenge();
    await startBuild(Promise.resolve(compiled));
    expect(
      await screen.findByRole("button", { name: SUBMIT }, { timeout: 5000 })
    ).toBeInTheDocument();

    // Rejected only once the run awaits it, so the rejection is handled.
    const gate = deferred<void>();
    await startBuild(
      gate.promise.then(() => Promise.reject(new Error("network down")))
    );
    gate.resolve();
    await waitFor(() => expect(shown()).toBe(false));
    await waitFor(() => expect(buildButton()).not.toBeDisabled());
    expect(
      screen.queryByRole("button", { name: SUBMIT })
    ).not.toBeInTheDocument();
  });

  it("mounts the status region before the message arrives", async () => {
    renderChallenge();
    const regions = screen.getAllByRole("status");
    expect(regions.some((el) => el.textContent === "")).toBe(true);
    const answer = deferred<typeof compiled>();
    await startBuild(answer.promise);
    await waitFor(() => expect(announced()).toBe(BUILDING));
    answer.resolve(compiled);
  });
});
