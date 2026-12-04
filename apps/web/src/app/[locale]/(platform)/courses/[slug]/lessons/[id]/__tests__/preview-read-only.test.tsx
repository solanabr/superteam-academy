// @vitest-environment jsdom
// A course preview shows the lesson page with `readOnly`. These run the real
// lesson page, code block, ChallengeInterface and ChallengeRunner over a fake
// Monaco, and count what a click on Run starts.
import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterEach,
} from "vitest";
import { useEffect } from "react";
import {
  render,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { EditorProps, Monaco } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import type { Lesson } from "@superteam-lms/types";
import messages from "@/messages/en.json";
import { LessonPageClient } from "../lesson-client";

const h = vi.hoisted(() => ({ mounts: 0, workers: 0 }));

const STARTER = "export function add() {\n  return 2;\n}\n";

vi.mock("@monaco-editor/react", () => ({
  __esModule: true,
  default: function FakeMonaco(props: EditorProps) {
    useEffect(() => {
      const instance = {
        onDidFocusEditorWidget: () => ({ dispose() {} }),
        onDidBlurEditorWidget: () => ({ dispose() {} }),
        getDomNode: () => document.createElement("div"),
        getValue: () => props.defaultValue ?? "",
        setValue: () => {},
      };
      h.mounts += 1;
      props.onMount?.(
        instance as unknown as editor.IStandaloneCodeEditor,
        {} as Monaco
      );
      // Mount once, as Monaco does.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <textarea />;
  },
  loader: { config: vi.fn() },
}));
vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "dark" }),
}));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/auth/auth-provider", () => ({
  useAuth: () => ({
    userId: "admin-1",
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
            maybeSingle: () => Promise.resolve({ data: null }),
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
    handleEnroll: () => {},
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
vi.mock("@/components/editor/output-panel", () => ({
  OutputPanel: () => null,
}));
vi.mock("@/components/editor/ai-partner/ai-partner-pane", () => ({
  AiPartnerPane: () => null,
}));
vi.mock("@/components/deploy/deploy-panel", () => ({
  DeployPanel: () => null,
}));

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

const lesson = {
  _id: "lesson-1",
  title: "One rung",
  slug: "one-rung",
  blocks: [
    {
      _type: "code",
      key: "only",
      language: "typescript",
      buildType: "standard",
      deployable: false,
      starter: STARTER,
      tests: [
        { id: "t1", description: "returns 2", input: "", expectedOutput: "2" },
      ],
      hints: [],
    },
  ],
} as unknown as Lesson;

const fetchSpy = vi.fn();

async function open(readOnly: boolean) {
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <LessonPageClient
        lesson={lesson}
        allLessons={[
          { _id: "lesson-1", title: "L", slug: "one-rung" } as never,
        ]}
        locale="en"
        courseSlug="course"
        courseId="course-1"
        courseXpPerLesson={30}
        readOnly={readOnly}
      />
    </NextIntlClientProvider>
  );
  await waitFor(() => expect(h.mounts).toBe(1), { timeout: 15_000 });
  return screen.getByRole("button", { name: "Run Code" });
}

/** The requests a click on Run caused: the ones after the page settled. */
async function requestsAfter(action: () => void): Promise<string[]> {
  await new Promise((resolve) => setTimeout(resolve, 200));
  const before = fetchSpy.mock.calls.length;
  action();
  await new Promise((resolve) => setTimeout(resolve, 300));
  return fetchSpy.mock.calls.slice(before).map((call) => String(call[0]));
}

// The editor chunk's first import is slow on a busy machine.
beforeAll(async () => {
  await import("@/components/editor/challenge-interface");
}, 60_000);

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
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
  Object.defineProperty(globalThis, "IntersectionObserver", {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
});

beforeEach(() => {
  h.mounts = 0;
  h.workers = 0;
  fetchSpy.mockReset();
  fetchSpy.mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchSpy);
  vi.stubGlobal("Worker", CountingWorker);
  URL.createObjectURL = vi.fn(() => "blob:test");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("lesson page in a course preview", () => {
  it("starts no worker and sends no request when Run is clicked", async () => {
    const run = await open(true);
    const requests = await requestsAfter(() => fireEvent.click(run));

    expect(h.workers).toBe(0);
    expect(requests).toEqual([]);
    expect(run).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByText(messages.lesson.previewReadOnly)
    ).toBeInTheDocument();
  }, 30_000);
});

describe("lesson page outside a preview", () => {
  it("runs the code in a worker when Run is clicked", async () => {
    const run = await open(false);
    fireEvent.click(run);

    await waitFor(() => expect(h.workers).toBe(1));
    expect(
      screen.queryByText(messages.lesson.previewReadOnly)
    ).not.toBeInTheDocument();
  }, 30_000);
});
