// @vitest-environment jsdom
import type { ComponentType, ReactElement } from "react";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, render, screen, cleanup } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { CodeBlockData, Lesson } from "@superteam-lms/types";
import {
  DEVNET_GENESIS_HASH,
  MAINNET_GENESIS_HASH,
} from "@/lib/solana/network";
import en from "@/messages/en.json";
import ptBR from "@/messages/pt-BR.json";
import es from "@/messages/es.json";
import { WalletFundingBlock } from "../wallet-funding-block";
import { DeployedProgramCardBlock } from "../deployed-program-card-block";
import { CodeBlock } from "../code-block";
import { ProgramExplorerBlock } from "../program-explorer-block";
import type { BlockContext } from "../types";

// Every dynamic import (funding card, deploy panel, challenge editor) renders
// as a stub that exposes the props it would receive.
vi.mock("next/dynamic", () => ({
  default: (): ComponentType<Record<string, unknown>> =>
    function DynamicStub(props) {
      return (
        <div
          data-testid="dynamic-stub"
          data-deployable={String(props.isDeployable)}
          data-call-panel={String(props.callPanel)}
          data-idl={JSON.stringify(props.programIdl)}
        />
      );
    },
}));

// The lab connection. A code block must not act on its devnet check: Submit
// stays locked until a deploy is recorded, whatever the check says.
const lab = vi.hoisted(() => ({
  connection: { getGenesisHash: (): Promise<string> => Promise.resolve("") },
}));
vi.mock("@/lib/solana/lab-connection", () => ({
  useLabConnection: () => ({ connection: lab.connection }),
}));

const codeBlock: CodeBlockData = {
  _type: "code",
  key: "ping-program",
  language: "rust",
  buildType: "buildable",
  deployable: true,
  starter: "",
  solution: "",
  tests: [],
};

function makeCtx(): BlockContext {
  const lesson: Lesson = {
    _id: "lesson-b2s-your-first-solana-program",
    title: "Your first Solana program",
    slug: "your-first-solana-program",
    blocks: [codeBlock],
  };
  return {
    lesson,
    courseSlug: "btc-to-sol-evolution",
    courseId: "course-btc-to-sol-evolution",
    locale: "en",
    isEnrolled: true,
    isCompleted: false,
    lessonNumber: 1,
    xpReward: 20,
    earnedXp: null,
    onEnroll: vi.fn(),
    setProof: vi.fn(),
    setQuizAnswered: vi.fn(),
    setBlockDone: vi.fn(),
    aiSuppressed: false,
    capstoneAiOff: false,
    buildUuid: null,
    programKeypairSecret: null,
    resetBuild: vi.fn(),
    canSubmit: true,
  };
}

function renderWithIntl(
  ui: ReactElement,
  locale = "en",
  messages: Record<string, unknown> = en
) {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      {ui}
    </NextIntlClientProvider>
  );
}

const fundingBlock = { _type: "wallet-funding" as const, key: "fund" };
const deployBlock = {
  _type: "deployed-program-card" as const,
  key: "deployed",
};
const explorerBlock = {
  _type: "program-explorer" as const,
  key: "explorer",
  idl: "{}",
};

const DEVNET_RPC = "https://api.devnet.solana.com";
const MAINNET_RPC = "https://api.mainnet-beta.solana.com";

beforeEach(() => {
  // A new object each test: the devnet check is kept per connection.
  lab.connection = { getGenesisHash: async () => DEVNET_GENESIS_HASH };
  vi.stubEnv("NEXT_PUBLIC_SOLANA_NETWORK", "devnet");
  vi.stubEnv("NEXT_PUBLIC_SOLANA_RPC_URL", DEVNET_RPC);
  vi.stubEnv("NEXT_PUBLIC_LAB_RPC_URL", DEVNET_RPC);
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("deploy blocks with the in-lesson deploy on", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_LEARNER_DEPLOY_ENABLED", "true");
  });

  it("mount the funding card, the deploy panel and the program explorer", () => {
    renderWithIntl(
      <>
        <WalletFundingBlock block={fundingBlock} ctx={makeCtx()} />
        <DeployedProgramCardBlock block={deployBlock} ctx={makeCtx()} />
        <ProgramExplorerBlock block={explorerBlock} ctx={makeCtx()} />
      </>
    );
    expect(screen.getAllByTestId("dynamic-stub")).toHaveLength(3);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("give the deploy panel the build's IDL and its call panel", () => {
    const programIdl = {
      address: "GDDMwNyyx8uB6zrqwBFHjLLG3TBYk2F8Az4yrQC5RzMp",
      metadata: { name: "first_program" },
      instructions: [],
    };
    renderWithIntl(
      <DeployedProgramCardBlock
        block={deployBlock}
        ctx={{ ...makeCtx(), programIdl }}
      />
    );
    const stub = screen.getByTestId("dynamic-stub");
    expect(stub.dataset.callPanel).toBe("true");
    expect(JSON.parse(stub.dataset.idl!)).toEqual(programIdl);
  });

  it("leave the call panel to the lesson's own program explorer", () => {
    const ctx = makeCtx();
    ctx.lesson.blocks = [codeBlock, explorerBlock];
    renderWithIntl(<DeployedProgramCardBlock block={deployBlock} ctx={ctx} />);
    expect(screen.getByTestId("dynamic-stub").dataset.callPanel).toBe("false");
  });

  it("keep a deployable code block waiting on the deploy", () => {
    renderWithIntl(<CodeBlock block={codeBlock} ctx={makeCtx()} />);
    expect(screen.getByTestId("dynamic-stub").dataset.deployable).toBe("true");
  });

  it.each([
    ["answers with mainnet's genesis hash", async () => MAINNET_GENESIS_HASH],
    [
      "does not answer the genesis read",
      async (): Promise<string> => {
        throw new Error("rpc down");
      },
    ],
  ])(
    "keep the code block's Submit locked when the lab RPC %s",
    async (_name, getGenesisHash) => {
      lab.connection = { getGenesisHash };
      renderWithIntl(<CodeBlock block={codeBlock} ctx={makeCtx()} />);
      // Long enough for a devnet check to settle, had the block run one.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(screen.getByTestId("dynamic-stub").dataset.deployable).toBe(
        "true"
      );
    }
  );

  describe.each([
    ["with a devnet lab RPC", DEVNET_RPC],
    ["with no lab RPC configured", ""],
  ])("and the app on mainnet, %s", (_name, labRpc) => {
    beforeEach(() => {
      vi.stubEnv("NEXT_PUBLIC_SOLANA_NETWORK", "mainnet-beta");
      vi.stubEnv("NEXT_PUBLIC_SOLANA_RPC_URL", MAINNET_RPC);
      vi.stubEnv("NEXT_PUBLIC_LAB_RPC_URL", labRpc);
    });

    it("still mount the funding card, the deploy panel and the program explorer", () => {
      renderWithIntl(
        <>
          <WalletFundingBlock block={fundingBlock} ctx={makeCtx()} />
          <DeployedProgramCardBlock block={deployBlock} ctx={makeCtx()} />
          <ProgramExplorerBlock block={explorerBlock} ctx={makeCtx()} />
        </>
      );
      expect(screen.getAllByTestId("dynamic-stub")).toHaveLength(3);
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("still keep a deployable code block waiting on the deploy", () => {
      renderWithIntl(<CodeBlock block={codeBlock} ctx={makeCtx()} />);
      expect(screen.getByTestId("dynamic-stub").dataset.deployable).toBe(
        "true"
      );
    });
  });
});

describe.each([
  ["the flag is off", { flag: "", labRpc: DEVNET_RPC }],
  ["the lab RPC names mainnet", { flag: "true", labRpc: MAINNET_RPC }],
])("deploy blocks when %s", (_name, { flag, labRpc }) => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_LEARNER_DEPLOY_ENABLED", flag);
    vi.stubEnv("NEXT_PUBLIC_LAB_RPC_URL", labRpc);
  });

  it("show a notice instead of the funding card, the deploy panel and the program explorer", () => {
    renderWithIntl(
      <>
        <WalletFundingBlock block={fundingBlock} ctx={makeCtx()} />
        <DeployedProgramCardBlock block={deployBlock} ctx={makeCtx()} />
        <ProgramExplorerBlock block={explorerBlock} ctx={makeCtx()} />
      </>
    );
    expect(screen.queryByTestId("dynamic-stub")).toBeNull();
    const notices = screen.getAllByRole("status");
    expect(notices).toHaveLength(3);
    expect(notices[0]).toHaveTextContent("Wallet funding is paused");
    expect(notices[1]).toHaveTextContent(
      "Deploying from the lesson is coming back soon"
    );
    expect(notices[1]).toHaveTextContent("You can still finish this lesson");
    expect(notices[2]).toHaveTextContent(
      "Sending transactions from the lesson is coming back soon"
    );
    // Switched off is not "cannot reach devnet": that notice is for a lab
    // that is on and fails its devnet check.
    for (const notice of notices) {
      expect(notice).not.toHaveTextContent("cannot reach");
    }
  });

  it("never names a cluster", () => {
    for (const [locale, messages] of [
      ["en", en],
      ["pt-BR", ptBR],
      ["es", es],
    ] as const) {
      const { container, unmount } = renderWithIntl(
        <>
          <WalletFundingBlock block={fundingBlock} ctx={makeCtx()} />
          <DeployedProgramCardBlock block={deployBlock} ctx={makeCtx()} />
          <ProgramExplorerBlock block={explorerBlock} ctx={makeCtx()} />
        </>,
        locale,
        messages
      );
      expect(container.textContent?.toLowerCase()).not.toMatch(
        /devnet|mainnet|testnet/
      );
      unmount();
    }
  });

  it("let the code block submit without a deploy", () => {
    renderWithIntl(<CodeBlock block={codeBlock} ctx={makeCtx()} />);
    expect(screen.getByTestId("dynamic-stub").dataset.deployable).toBe("false");
  });

  it.each([
    ["pt-BR", ptBR, "O deploy pela lição volta em breve"],
    ["es", es, "El despliegue desde la lección vuelve pronto"],
  ])("is translated (%s)", (locale, messages, title) => {
    renderWithIntl(
      <DeployedProgramCardBlock block={deployBlock} ctx={makeCtx()} />,
      locale,
      messages
    );
    expect(screen.getByRole("status")).toHaveTextContent(title);
  });
});

describe("deploy blocks for a visitor who is not enrolled", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_LEARNER_DEPLOY_ENABLED", "true");
    localStorage.clear();
  });

  function renderLab(locale = "en", messages: Record<string, unknown> = en) {
    const ctx = { ...makeCtx(), isEnrolled: false };
    return renderWithIntl(
      <>
        <WalletFundingBlock block={fundingBlock} ctx={ctx} />
        <DeployedProgramCardBlock block={deployBlock} ctx={ctx} />
        <ProgramExplorerBlock block={explorerBlock} ctx={ctx} />
      </>,
      locale,
      messages
    );
  }

  it("mount no funding card, deploy panel or program explorer", () => {
    renderLab();
    expect(screen.queryByTestId("dynamic-stub")).toBeNull();
  });

  it.each([
    ["en", en],
    ["pt-BR", ptBR],
    ["es", es],
  ] as const)("say in %s to enroll to use the lab", (locale, messages) => {
    renderLab(locale, messages);
    expect(
      screen.getAllByText(messages.deploy.labKey.enrollRequired)
    ).toHaveLength(3);
  });

  it("create no lab key", () => {
    renderLab();
    expect(
      Object.keys(localStorage).filter((key) => key.startsWith("lab-keypair:"))
    ).toEqual([]);
  });

  it("keep the paused notice when the lab is off", () => {
    vi.stubEnv("NEXT_PUBLIC_LEARNER_DEPLOY_ENABLED", "");
    renderLab();
    expect(screen.getAllByRole("status")).toHaveLength(3);
    expect(screen.queryByText(en.deploy.labKey.enrollRequired)).toBeNull();
  });
});
