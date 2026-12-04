// @vitest-environment jsdom
// A course preview offers no Submit, also when the tests have passed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { TestCase } from "@superteam-lms/types";
import messages from "@/messages/en.json";
import { ChallengeRunner } from "../challenge-runner";

vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/build-server/client", () => ({ buildProgram: vi.fn() }));
vi.mock("@superteam-lms/deploy", () => ({ setCachedBinary: vi.fn() }));

/** jsdom has no Worker. This one runs the runner's real worker source in place. */
class InlineWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  terminate() {}
  postMessage(data: unknown) {
    const onMessage = (event: { data: unknown }) => this.onmessage?.(event);
    void workerSource.then((source) => {
      const self: { onmessage?: (e: { data: unknown }) => void } & {
        postMessage: (data: unknown) => void;
      } = { postMessage: (out) => onMessage({ data: out }) };
      new Function("self", source)(self);
      self.onmessage?.({ data });
    });
  }
}

let workerSource: Promise<string>;

beforeEach(() => {
  vi.stubGlobal("Worker", InlineWorker);
  URL.createObjectURL = (blob: Blob | MediaSource) => {
    const file = blob as Blob;
    workerSource = new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(file);
    });
    return "blob:worker";
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const tests: TestCase[] = [
  {
    id: "t1",
    description: "returns the amount",
    input: "",
    expectedOutput: "result.amount === 5",
  },
];
const PASSING = "async function solve() { return { amount: 5 }; }";
const SUBMIT = new RegExp(`^${messages.lesson.submitSolution}`);

function runner(readOnly: boolean) {
  return (
    <NextIntlClientProvider locale="en" messages={messages}>
      <ChallengeRunner
        getCode={() => PASSING}
        tests={tests}
        language="typescript"
        starter=""
        onResult={vi.fn()}
        onSubmit={vi.fn()}
        isComplete={false}
        readOnly={readOnly}
        xpReward={50}
      />
    </NextIntlClientProvider>
  );
}

describe("ChallengeRunner Submit", () => {
  it("shows after a pass in a lesson, and not in a course preview", async () => {
    const view = render(runner(false));
    fireEvent.click(screen.getByRole("button", { name: /Run Code/ }));
    expect(
      await screen.findByRole("button", { name: SUBMIT }, { timeout: 4000 })
    ).toBeInTheDocument();

    view.rerender(runner(true));

    expect(screen.queryByRole("button", { name: SUBMIT })).toBeNull();
  });
});
