// @vitest-environment jsdom
// The editor (ChallengeInterface) and the deploy panel (DeployPanel) rendered
// together, so the window events between them (`superteam:run-state`,
// `superteam:request-submit`) run end to end, and the build request goes
// through the real build client with only `fetch` stubbed. Written as the
// review's probes on main c34880e2, kept as this change's tests.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { TestCase } from "@superteam-lms/types";
import messages from "@/messages/en.json";
import { resetAnalyticsEventDedupeForTests } from "@/lib/analytics/events";
import { ChallengeInterface } from "@/components/editor/challenge-interface";
import { DeployPanel } from "@/components/deploy/deploy-panel";

// Each case deploys from the panel and runs a build: slow on a loaded machine.
vi.setConfig({ testTimeout: 15_000 });

const WALLET = Keypair.generate().publicKey.toBase58();
const PROGRAM_ID = "GDDMwNyyx8uB6zrqwBFHjLLG3TBYk2F8Az4yrQC5RzMp";

const h = vi.hoisted(() => ({
  publicKey: null as unknown,
  deployProgram: vi.fn(),
  // The next answer of POST /api/build-program, set per test.
  buildAnswer: null as null | (() => Promise<unknown>),
  snaps: [] as { passed: boolean; failed: boolean }[],
}));

// --- The deploy panel's mocks (deploy-panel-states.test.tsx) ---
vi.mock("@/hooks/use-lab-key", () => ({
  useLabKey: () => ({
    status: "ready",
    signer: {
      publicKey: h.publicKey,
      signTransaction: vi.fn(),
      signAllTransactions: vi.fn(),
      signMessage: async () => new Uint8Array(64),
    },
    address: (h.publicKey as PublicKey).toBase58(),
    create: vi.fn(),
    forget: vi.fn(() => true),
  }),
}));
vi.mock("@/lib/solana/lab-connection", () => ({
  useLabConnection: () => ({ connection: { getBalance: async () => 0 } }),
}));
vi.mock("@/hooks/use-lab-devnet-guard", () => {
  const guard = { status: "devnet", ensureDevnet: async () => true };
  return { useLabDevnetGuard: () => guard };
});
vi.mock("@solana/wallet-adapter-react", () => ({}));
vi.mock("@/lib/auth/auth-provider", () => ({
  useAuth: () => ({ userId: "user-1", isLoading: false }),
}));
vi.mock("@superteam-lms/deploy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@superteam-lms/deploy")>()),
  deployProgram: h.deployProgram,
  resumeDeployment: vi.fn(),
  getCachedBinaryLength: () => null,
  estimateDeployCost: vi.fn(),
  createAirdropRequest: vi.fn(),
}));
vi.mock("@/lib/gamification/celebration", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/gamification/celebration")>()),
  celebrate: vi.fn(),
}));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));

// --- The editor's mocks (challenge-interface.build-progress.test.tsx) ---
vi.mock("@/components/editor/code-editor", async () => {
  const React = await import("react");
  return {
    CodeEditor: React.forwardRef(function MockCodeEditor() {
      return React.createElement("textarea", { "data-testid": "editor" });
    }),
    resetEditorStorage: vi.fn(),
  };
});
vi.mock("@/components/editor/ai-partner/ai-partner-pane", () => ({
  AiPartnerPane: (props: {
    solutionPassed?: boolean;
    hasFailedRun?: boolean;
  }) => {
    h.snaps.push({
      passed: props.solutionPassed === true,
      failed: props.hasFailedRun === true,
    });
    return null;
  },
}));

const BUILDING = messages.lesson.buildingProgram;
const SUBMIT_LESSON = /Submit lesson/;
const SUBMIT_TOOLBAR = new RegExp(`^${messages.lesson.submitSolution}`);
const tests: TestCase[] = [
  {
    id: "t1",
    description: "Program compiles successfully",
    input: "",
    expectedOutput: "true",
  },
];

const response = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});
const COMPILED = response(200, { success: true, stderr: "", uuid: "u1" });
// What /api/build-program answered for an expired session before this change
// (kind "rejected"): the client reads any 401 as an expired session.
const SESSION_EXPIRED = response(401, {
  success: false,
  stderr: "",
  uuid: null,
  error: "Authentication required",
  kind: "rejected",
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function renderEditor(
  onComplete = vi.fn(),
  overrides: Partial<Parameters<typeof ChallengeInterface>[0]> = {}
) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <ChallengeInterface
        lessonId="lesson-1"
        courseId="course-btc-to-sol"
        courseSlug="btc-to-sol-evolution"
        lessonSlug="first-build"
        initialCode={'declare_id!("Fg6");\n'}
        language="rust"
        buildType="buildable"
        tests={tests}
        hints={[]}
        xpReward={50}
        isDeployable
        isEnrolled
        onComplete={onComplete}
        {...overrides}
      />
    </NextIntlClientProvider>
  );
}

function renderPanel() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <DeployPanel
        buildUuid="build-uuid-123"
        lessonId="lesson-1"
        courseSlug="btc-to-sol-evolution"
        courseId="course-btc-to-sol"
        xpReward={50}
      />
    </NextIntlClientProvider>
  );
}

const buildButton = () => screen.getByRole("button", { name: "Build" });
const building = () => screen.queryAllByText(BUILDING).length > 0;

/** Clicks Build with the next answer, and waits until the request is out. */
async function build(answer: () => Promise<unknown>) {
  h.buildAnswer = answer;
  await waitFor(() => expect(buildButton()).not.toBeDisabled());
  fireEvent.click(buildButton());
  await waitFor(() => expect(building()).toBe(true));
}

/** Deploys from the panel and returns the success card's Submit. */
async function deployAndGetCardSubmit(): Promise<HTMLButtonElement> {
  h.deployProgram.mockResolvedValue({
    programId: PROGRAM_ID,
    programIdPubkey: new PublicKey(PROGRAM_ID),
    totalChunks: 3,
    durationMs: 12_000,
    rentLamports: 1_500_000,
  });
  (await screen.findByRole("button", { name: "Deploy to Devnet" })).click();
  return (await screen.findByRole("button", {
    name: SUBMIT_LESSON,
  })) as HTMLButtonElement;
}

beforeEach(() => {
  h.publicKey = new PublicKey(WALLET);
  h.deployProgram.mockReset();
  h.buildAnswer = null;
  h.snaps.length = 0;
  localStorage.clear();
  sessionStorage.clear();
  resetAnalyticsEventDedupeForTests();
  // jsdom has no scrollIntoView; the panel reveals itself after a build.
  if (!Element.prototype.scrollIntoView)
    Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/build-program" && init?.method === "POST") {
        if (!h.buildAnswer) throw new Error("no build answer set");
        return h.buildAnswer();
      }
      if (!init || init.method !== "POST")
        return response(200, { deployed: false });
      return response(200, {});
    })
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("next editor PR: the deploy card and the run in flight", () => {
  it("P0: a card mounted before the run is disabled while it runs", async () => {
    renderEditor();
    renderPanel();
    const submit = await deployAndGetCardSubmit();
    await waitFor(() => expect(submit).not.toBeDisabled());
    const answer = deferred<unknown>();
    await build(() => answer.promise);
    await waitFor(() => expect(submit).toBeDisabled());
    answer.resolve(COMPILED);
    await waitFor(() => expect(building()).toBe(false));
    await waitFor(() => expect(submit).not.toBeDisabled());
  });

  it("P1 (U1): a card mounted during a run shows Submit disabled until the run ends", async () => {
    renderEditor();
    const answer = deferred<unknown>();
    await build(() => answer.promise);

    // The panel mounts now, as it does when enrolment lands mid-build.
    renderPanel();
    const submit = await deployAndGetCardSubmit();
    await waitFor(() => expect(submit).toBeDisabled());

    answer.resolve(COMPILED);
    await waitFor(() => expect(building()).toBe(false));
    await waitFor(() => expect(submit).not.toBeDisabled());
  });

  it("P2: the editor unmounting mid-run releases the card's Submit", async () => {
    const editor = renderEditor();
    renderPanel();
    const submit = await deployAndGetCardSubmit();
    await waitFor(() => expect(submit).not.toBeDisabled());
    const answer = deferred<unknown>();
    await build(() => answer.promise);
    await waitFor(() => expect(submit).toBeDisabled());

    editor.unmount();
    await waitFor(() => expect(submit).not.toBeDisabled());
    answer.resolve(COMPILED);
  });
});

describe("next editor PR: an expired session during a build", () => {
  it("P3a: a 401 build shows a notice to sign in again, offers no Submit and completes nothing", async () => {
    const onComplete = vi.fn();
    renderEditor(onComplete);
    expect(screen.queryByText(/sign in/i)).toBeNull();

    await build(async () => SESSION_EXPIRED);
    await waitFor(() => expect(building()).toBe(false));

    expect((await screen.findAllByText(/sign in/i)).length).toBeGreaterThan(0);
    expect(
      screen.getByRole("button", { name: messages.common.signIn })
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: SUBMIT_TOOLBAR })).toBeNull();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("P3b: a 401 build is not a failed run", async () => {
    renderEditor();
    await build(async () => SESSION_EXPIRED);
    await waitFor(() => expect(building()).toBe(false));
    // Not the learner's code: no failed run, so no Propose (a billed turn) and
    // no failed test rows from it.
    await waitFor(() => expect(h.snaps.length).toBeGreaterThan(0));
    expect(h.snaps.at(-1)?.failed).toBe(false);
  });

  it("P3c: after a pass, a 401 build leaves the pass standing (Review and Submit)", async () => {
    // The toolbar's Submit: a deployable lesson submits from the deploy card.
    renderEditor(vi.fn(), { isDeployable: false });
    await build(async () => COMPILED);
    await waitFor(() => expect(building()).toBe(false));
    expect(
      await screen.findByRole("button", { name: SUBMIT_TOOLBAR })
    ).toBeInTheDocument();

    await build(async () => SESSION_EXPIRED);
    await waitFor(() => expect(building()).toBe(false));
    expect((await screen.findAllByText(/sign in/i)).length).toBeGreaterThan(0);
    expect(h.snaps.at(-1)?.passed).toBe(true);
    expect(
      screen.getByRole("button", { name: SUBMIT_TOOLBAR })
    ).toBeInTheDocument();
  });
});
