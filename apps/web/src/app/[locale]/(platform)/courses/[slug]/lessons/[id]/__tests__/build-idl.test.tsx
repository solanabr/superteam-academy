// @vitest-environment jsdom
// The IDL of the latest build, on its way from the editor's build event to the
// lesson's deploy card.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { Lesson } from "@superteam-lms/types";
import messages from "@/messages/en.json";
import type { ProgramIdl } from "@/lib/deploy/program-idl";
import { LessonPageClient } from "../lesson-client";

vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/auth/auth-provider", () => ({
  useAuth: () => ({
    userId: "user-1",
    profile: { wallet_address: "wallet" },
    isLoading: false,
  }),
}));
// Enrolled, and the lesson not yet complete.
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    from: (table: string) => {
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: () =>
          Promise.resolve({
            data: table === "enrollments" ? { id: "e1" } : null,
          }),
      };
      return query;
    },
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
vi.mock("@/components/auth/auth-modal", () => ({ AuthModal: () => null }));
vi.mock("@/components/wallet/linked-wallet-prompt", () => ({
  LinkedWalletPrompt: () => null,
}));
vi.mock("@/components/deploy/deploy-panel", () => ({
  DeployPanel: (props: {
    buildUuid: string;
    programIdl: ProgramIdl | null;
    onBuildExpired: () => void;
  }) => (
    <button data-testid="deploy-panel" onClick={props.onBuildExpired}>
      {`${props.buildUuid} ${props.programIdl?.metadata.name ?? "no IDL"}`}
    </button>
  ),
}));

const lesson = {
  _id: "lesson-1",
  title: "Deploy",
  slug: "deploy",
  blocks: [{ _type: "deployed-program-card", key: "deployed" }],
} as unknown as Lesson;

function build(buildUuid: string, name?: string) {
  const programIdl = name && { address: "a", metadata: { name } };
  act(() => {
    window.dispatchEvent(
      new CustomEvent("superteam:build-complete", {
        detail: { buildUuid, programKeypairSecret: [1], programIdl },
      })
    );
  });
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_LEARNER_DEPLOY_ENABLED", "true");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 200 }))
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the lesson's deploy card", () => {
  it("has the IDL of the latest build only", async () => {
    render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <LessonPageClient
          lesson={lesson}
          allLessons={[
            { _id: "lesson-1", title: "L", slug: "deploy" } as never,
          ]}
          locale="en"
          courseSlug="course"
          courseId="course-1"
          courseXpPerLesson={30}
        />
      </NextIntlClientProvider>
    );
    const panel = await screen.findByTestId("deploy-panel", undefined, {
      timeout: 15_000,
    });
    expect(panel).toHaveTextContent("no IDL");

    build("u1", "first_program");
    expect(panel).toHaveTextContent("u1 first_program");
    build("u2", "second_program");
    expect(panel).toHaveTextContent("u2 second_program");
    // A build the server gave no IDL for, such as a failed one.
    build("u3");
    expect(panel).toHaveTextContent("u3 no IDL");

    build("u4", "first_program");
    act(() => panel.click());
    expect(panel).toHaveTextContent("no IDL");
    expect(panel).not.toHaveTextContent("u4");
  }, 30_000);
});
