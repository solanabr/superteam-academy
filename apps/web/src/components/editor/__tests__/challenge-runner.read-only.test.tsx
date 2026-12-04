// @vitest-environment jsdom
// A course preview is read-only: Run, Build and Submit do nothing there.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRef } from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { TestCase } from "@superteam-lms/types";
import {
  CHALLENGE_PROOF_EVENT,
  LESSON_COMPLETE_EVENT,
} from "@/lib/lessons/lesson-events";
import messages from "@/messages/en.json";
import { ChallengeInterface } from "../challenge-interface";
import { ChallengeRunner } from "../challenge-runner";
import type { CodeEditorProps } from "../types";

const h = vi.hoisted(() => ({
  executeRustCode: vi.fn(),
  workers: 0,
}));

vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/rust/execute", () => ({ executeRustCode: h.executeRustCode }));
vi.mock("@superteam-lms/deploy", () => ({ setCachedBinary: vi.fn() }));
vi.mock("../code-editor", async () => {
  const React = await import("react");
  return {
    CodeEditor: React.forwardRef(function MockCodeEditor(
      props: CodeEditorProps
    ) {
      return React.createElement("textarea", {
        "data-testid": "editor",
        defaultValue: props.initialCode,
      });
    }),
    resetEditorStorage: vi.fn(),
  };
});
vi.mock("../ai-partner/ai-partner-pane", () => ({ AiPartnerPane: () => null }));
vi.mock("../output-panel", () => ({ OutputPanel: () => null }));

/** Counts each worker a run starts, and answers nothing. */
class CountingWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  constructor() {
    h.workers += 1;
  }
  postMessage() {}
  terminate() {}
}

const tests: TestCase[] = [
  { id: "t1", description: "returns 2", input: "", expectedOutput: "2" },
];
const CODE = "export function add() {\n  return 2;\n}\n";
const NOTE = messages.lesson.previewReadOnly;

const fetchSpy = vi.fn();

beforeEach(() => {
  h.workers = 0;
  h.executeRustCode.mockReset();
  fetchSpy.mockReset();
  fetchSpy.mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("Worker", CountingWorker);
  vi.stubGlobal("fetch", fetchSpy);
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
  );
  URL.createObjectURL = vi.fn(() => "blob:test");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderRunner(props: {
  readOnly?: boolean;
  language?: "typescript" | "rust";
  buildType?: "buildable";
}) {
  const onRunStart = vi.fn();
  const onSubmit = vi.fn();
  const runButtonRef = createRef<HTMLButtonElement>();
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <ChallengeRunner
        getCode={() => CODE}
        tests={tests}
        language={props.language ?? "typescript"}
        buildType={props.buildType}
        starter={CODE}
        onResult={vi.fn()}
        onRunStart={onRunStart}
        onRunEnd={vi.fn()}
        onSubmit={onSubmit}
        isComplete={false}
        readOnly={props.readOnly}
        xpReward={20}
        runButtonRef={runButtonRef}
      />
    </NextIntlClientProvider>
  );
  return { onRunStart, onSubmit, runButtonRef };
}

/** Lets a started run reach its worker or its request. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

describe("ChallengeRunner in a course preview", () => {
  it("starts no worker and sends no request when Run is clicked", async () => {
    const { onRunStart } = renderRunner({ readOnly: true });
    fireEvent.click(screen.getByRole("button", { name: "Run Code" }));
    await settle();

    expect(h.workers).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onRunStart).not.toHaveBeenCalled();
  });

  it("starts nothing on a click made by code", async () => {
    const { onRunStart, runButtonRef } = renderRunner({ readOnly: true });
    runButtonRef.current?.click();
    await settle();

    expect(h.workers).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onRunStart).not.toHaveBeenCalled();
  });

  it("sends no Rust run", async () => {
    renderRunner({ readOnly: true, language: "rust" });
    fireEvent.click(screen.getByRole("button", { name: "Run Code" }));
    await settle();

    expect(h.executeRustCode).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends no program build", async () => {
    renderRunner({ readOnly: true, language: "rust", buildType: "buildable" });
    fireEvent.click(screen.getByRole("button", { name: /Build/ }));
    await settle();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("says why, on the button and beside it, and keeps the button focusable", () => {
    renderRunner({ readOnly: true });
    const run = screen.getByRole("button", { name: "Run Code" });

    expect(run).toHaveAttribute("aria-disabled", "true");
    expect(run).toHaveAttribute("title", NOTE);
    expect(run).not.toBeDisabled();
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Submit/ })
    ).not.toBeInTheDocument();
  });
});

describe("ChallengeRunner in a lesson", () => {
  it("still runs the code in a worker", async () => {
    const { onRunStart } = renderRunner({});
    fireEvent.click(screen.getByRole("button", { name: "Run Code" }));

    await waitFor(() => expect(h.workers).toBe(1));
    expect(onRunStart).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });
});

describe("ChallengeInterface in a course preview", () => {
  function renderInterface(readOnly: boolean, isDeployable = false) {
    return render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ChallengeInterface
          lessonId="lesson-1"
          courseSlug="course"
          lessonSlug="lesson"
          initialCode={CODE}
          language="typescript"
          tests={tests}
          hints={[]}
          solution={CODE}
          xpReward={20}
          isAlreadyCompleted={false}
          isDeployable={isDeployable}
          readOnly={readOnly}
        />
      </NextIntlClientProvider>
    );
  }

  it("passes the preview state to the runner", async () => {
    renderInterface(true);
    fireEvent.click(screen.getByRole("button", { name: "Run Code" }));
    await settle();

    expect(h.workers).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getByText(NOTE)).toBeInTheDocument();
  });

  it("runs as before outside a preview", async () => {
    renderInterface(false);
    fireEvent.click(screen.getByRole("button", { name: "Run Code" }));

    await waitFor(() => expect(h.workers).toBe(1));
  });

  /** What a request to submit, as the deploy card sends it, leads to. */
  function submissionsAfterRequest(): string[] {
    const sent: string[] = [];
    const note = (event: Event) => sent.push(event.type);
    window.addEventListener(LESSON_COMPLETE_EVENT, note);
    window.addEventListener(CHALLENGE_PROOF_EVENT, note);
    fireEvent(
      window,
      new CustomEvent("superteam:request-submit", {
        detail: { lessonId: "lesson-1" },
      })
    );
    window.removeEventListener(LESSON_COMPLETE_EVENT, note);
    window.removeEventListener(CHALLENGE_PROOF_EVENT, note);
    return sent;
  }

  it("submits nothing when a submit is asked for", () => {
    renderInterface(true, true);

    expect(submissionsAfterRequest()).toEqual([]);
  });

  it("submits on the same request outside a preview", () => {
    renderInterface(false, true);

    expect(submissionsAfterRequest()).toEqual([LESSON_COMPLETE_EVENT]);
  });
});
