// @vitest-environment jsdom
// A submit whose completion request gets a 401 (the session expired) says to
// sign in again, not the generic retry copy, and the lesson does not complete.
// Written as the review's probe on main c34880e2 (harness from
// submit-payload.test.tsx), kept as this change's test.
import {
  describe,
  it,
  expect,
  vi,
  afterEach,
  beforeEach,
  beforeAll,
} from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { Lesson } from "@superteam-lms/types";
import messages from "@/messages/en.json";
import { LessonPageClient } from "@/app/[locale]/(platform)/courses/[slug]/lessons/[id]/lesson-client";

vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/auth/auth-provider", () => ({
  useAuth: () => ({
    userId: "user-1",
    profile: { wallet_address: "wallet" },
    isLoading: false,
  }),
}));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: () => Promise.resolve({ data: { id: "e" } }),
            eq: () => ({ maybeSingle: () => Promise.resolve({ data: null }) }),
          }),
        }),
      }),
    }),
  }),
}));
vi.mock("@/hooks/use-on-chain-enroll", () => ({
  useOnChainEnroll: () => ({
    isEnrolling: false,
    handleEnroll: vi.fn(),
    enrollError: null,
    reauthPrompt: null,
    isWalletResolving: false,
  }),
}));
vi.mock("@/components/community/thread-list", () => ({
  ThreadList: () => null,
}));
vi.mock("@/components/community/thread-composer", () => ({
  ThreadComposer: () => null,
}));
vi.mock("@/components/auth/auth-modal", () => ({
  AuthModal: ({ trigger }: { trigger?: React.ReactNode }) => <>{trigger}</>,
}));
vi.mock("@/components/wallet/linked-wallet-prompt", () => ({
  LinkedWalletPrompt: () => null,
}));
vi.mock("@/components/editor/code-editor", async () => {
  const React = await import("react");
  return {
    CodeEditor: React.forwardRef(function MockCodeEditor() {
      return React.createElement("textarea", { "data-testid": "editor" });
    }),
    resetEditorStorage: vi.fn(),
  };
});
vi.mock("@/components/editor/challenge-runner", async () => {
  const React = await import("react");
  return {
    ChallengeRunner: () =>
      React.createElement("div", { "data-testid": "runner" }),
  };
});
vi.mock("@/components/editor/ai-partner/ai-partner-pane", () => ({
  AiPartnerPane: () => null,
}));
vi.mock("@/components/editor/output-panel", () => ({
  OutputPanel: () => null,
}));
vi.mock("@/components/deploy/deploy-panel", () => ({
  DeployPanel: () => null,
}));

const lesson: Lesson = {
  _id: "lesson-1",
  title: "Your first Solana program",
  slug: "your-first-solana-program",
  blocks: [
    {
      _type: "code",
      key: "ping-program",
      language: "rust",
      buildType: "buildable",
      deployable: true,
      starter: "// starter",
      tests: [],
      hints: [],
    },
    {
      _type: "quiz",
      key: "check",
      questions: [
        {
          id: "q1",
          prompt: "What is a PDA?",
          multiSelect: false,
          options: [
            { id: "a", label: "A program-derived address", correct: true },
            { id: "b", label: "A private key", correct: false },
          ],
        },
      ],
    },
  ],
} as unknown as Lesson;

beforeAll(() => {
  class MockIntersectionObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(globalThis, "IntersectionObserver", {
    writable: true,
    configurable: true,
    value: MockIntersectionObserver,
  });
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

// The quiz persists its answers per lesson+block, and a previous test's save
// effect can land after this clear — so wipe on both sides of every test.
beforeEach(() => {
  window.localStorage.clear();
  vi.clearAllMocks();
  // The lesson is deployable; this keeps the in-lesson deploy on, as in production.
  vi.stubEnv("NEXT_PUBLIC_LEARNER_DEPLOY_ENABLED", "true");
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllEnvs();
});

function renderLesson() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <LessonPageClient
        lesson={lesson}
        allLessons={[
          { _id: "lesson-1", title: "L", slug: lesson.slug } as never,
        ]}
        locale="en"
        courseSlug="btc-to-sol-evolution"
        courseId="course-1"
        courseXpPerLesson={30}
      />
    </NextIntlClientProvider>
  );
}

function stubFetch401() {
  const fetchMock = vi.fn((url: string) =>
    Promise.resolve(
      url === "/api/lessons/complete"
        ? {
            ok: false,
            status: 401,
            json: () => Promise.resolve({ error: "Unauthorized" }),
          }
        : { ok: true, status: 200, json: () => Promise.resolve({}) }
    )
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function completionCall(
  fetchMock: ReturnType<typeof stubFetch401>
): [string, RequestInit] | undefined {
  const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
  return calls.find(([url]) => url === "/api/lessons/complete");
}

async function answerTheQuiz() {
  await waitFor(() =>
    expect(screen.getByLabelText("A program-derived address")).toBeTruthy()
  );
  fireEvent.click(screen.getByLabelText("A program-derived address"));
  fireEvent.click(screen.getByRole("button", { name: "Check answer" }));
}

/** The editor toolbar's Submit, which posts the completion event directly. */
function submitFromToolbar() {
  fireEvent(
    window,
    new CustomEvent("superteam:lesson-complete", {
      detail: { lessonId: "lesson-1", submittedCode: "// mine" },
    })
  );
}

describe("next editor PR: an expired session at submit", () => {
  it("P4: a 401 on the completion request shows a notice to sign in again, and the lesson does not complete", async () => {
    const fetchMock = stubFetch401();
    renderLesson();
    await answerTheQuiz();
    expect(screen.queryByText(/sign in/i)).toBeNull();

    submitFromToolbar();
    await waitFor(() => expect(completionCall(fetchMock)).toBeTruthy());

    expect((await screen.findAllByText(/sign in/i)).length).toBeGreaterThan(0);
    expect(
      screen.getAllByText(messages.lesson.completionSessionExpired).length
    ).toBeGreaterThan(0);
    // Retrying does not help an expired session, so the generic retry copy is the wrong message.
    expect(
      screen.queryByText(messages.lesson.completionFailedGeneric)
    ).toBeNull();
    expect(screen.queryByText(messages.lesson.lessonComplete)).toBeNull();
  });
});
