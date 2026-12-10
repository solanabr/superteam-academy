// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { PublicKey } from "@solana/web3.js";
import messages from "@/messages/en.json";
import type { ProgramIdl } from "@/lib/deploy/program-idl";
import { DeployPanel } from "../deploy-panel";

const LAB_KEY = new PublicKey("B7o8NfV81HzjuZFWQTTx3Xdvh77Dqoajwib3kWEnvzJF");
const PROGRAM_ID = "GDDMwNyyx8uB6zrqwBFHjLLG3TBYk2F8Az4yrQC5RzMp";

// Controllable mock state shared with the hoisted module mocks.
const h = vi.hoisted(() => ({
  deployProgram: vi.fn(),
  celebrate: vi.fn(),
}));

// The lab connection. The wallet-adapter mock below has no
// `useConnection`: a call on the app connection fails the test.
vi.mock("@/lib/solana/lab-connection", () => ({
  useLabConnection: () => ({ connection: {} }),
}));

// The lab's devnet check passes here; deploy-lab-connection.test.tsx covers it.
vi.mock("@/hooks/use-lab-devnet-guard", () => {
  const guard = { status: "devnet", ensureDevnet: async () => true };
  return { useLabDevnetGuard: () => guard };
});

vi.mock("@solana/wallet-adapter-react", () => ({}));

// The lab key signs. `LabKeyNote` reads the same hook.
vi.mock("@/hooks/use-lab-key", () => ({
  useLabKey: () => ({
    status: "ready",
    signer: {
      publicKey: LAB_KEY,
      signTransaction: vi.fn(),
      signAllTransactions: vi.fn(),
      signMessage: async () => new Uint8Array(64),
    },
    address: (LAB_KEY as PublicKey).toBase58(),
    create: vi.fn(),
    forget: vi.fn(),
  }),
}));

vi.mock("@/lib/auth/auth-provider", () => ({
  // No profile: the lab reads no linked wallet.
  useAuth: () => ({ userId: "user-1", isLoading: false }),
}));

vi.mock("@superteam-lms/deploy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@superteam-lms/deploy")>()),
  deployProgram: h.deployProgram,
  resumeDeployment: vi.fn(),
  // No binary is cached in this suite, so the funding gate reads nothing and
  // never runs — these tests describe the panel with funding already settled.
  getCachedBinaryLength: () => null,
  estimateDeployCost: vi.fn(),
}));

vi.mock("@/lib/gamification/celebration", () => ({ celebrate: h.celebrate }));

// The call panel has its own suite. Here it shows what it was given.
vi.mock("../generic-program-explorer", () => ({
  GenericProgramExplorer: (props: { idlJson: string; programId?: string }) => (
    <div data-testid="call-panel" data-program={props.programId}>
      {props.idlJson}
    </div>
  ),
}));

// POST status the save route returns; GET (existing-deployment check) always
// reports "not deployed" so the panel starts in its ready state.
let postStatus = 200;
let postBody: Record<string, unknown> = {};

function renderPanel(
  props: { programIdl?: ProgramIdl | null; callPanel?: boolean } = {}
) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <DeployPanel
        buildUuid="build-uuid-123"
        lessonId="lesson-1"
        courseSlug="solana-101"
        courseId="course-solana-101"
        {...props}
      />
    </NextIntlClientProvider>
  );
}

beforeEach(() => {
  h.deployProgram.mockReset();
  h.deployProgram.mockResolvedValue({
    programId: PROGRAM_ID,
    programIdPubkey: new PublicKey(PROGRAM_ID),
    totalChunks: 0,
    durationMs: 0,
    rentLamports: 0,
  });
  h.celebrate.mockClear();
  postStatus = 200;
  postBody = {};
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init || init.method !== "POST") {
        return { ok: true, json: async () => ({ deployed: false }) };
      }
      return {
        ok: postStatus >= 200 && postStatus < 300,
        status: postStatus,
        json: async () => postBody,
      };
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DeployPanel — save outcome after a successful deploy", () => {
  it("records the deploy and shows the recorded confirmation on save success", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Deploy to Devnet" }));

    await screen.findByText("Deployment recorded");
    // The POST to the save route actually fired (not swallowed).
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => (init as RequestInit | undefined)?.method === "POST"
      )
    ).toBe(true);
  });

  it("celebrates once the deploy is recorded, not before", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Deploy to Devnet" }));

    await screen.findByText("Deployment recorded");
    expect(h.celebrate).toHaveBeenCalledTimes(1);
    expect(h.celebrate).toHaveBeenCalledWith("deploy-success");
  });

  it("does not celebrate a deploy the server refused", async () => {
    postStatus = 400;
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Deploy to Devnet" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Couldn't record this deployment"
      )
    );
    expect(h.celebrate).not.toHaveBeenCalled();
  });

  it.each(["key_bound_elsewhere", "program_claimed_elsewhere"])(
    "says a %s deploy is recorded for another account, with no retry",
    async (code) => {
      postStatus = 409;
      postBody = { error: "x", code };
      renderPanel();
      fireEvent.click(screen.getByRole("button", { name: "Deploy to Devnet" }));

      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Recorded for another account"
        )
      );
      expect(
        screen.queryByRole("button", { name: "Retry saving" })
      ).not.toBeInTheDocument();
      expect(screen.getByRole("alert")).not.toHaveTextContent("Deploy again");
      expect(h.celebrate).not.toHaveBeenCalled();
    }
  );

  it("keeps the taken state after a reload, with no retry", async () => {
    postStatus = 409;
    postBody = { error: "x", code: "key_bound_elsewhere" };
    const first = renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Deploy to Devnet" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Recorded for another account"
      )
    );
    first.unmount();

    renderPanel();
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Recorded for another account"
      )
    );
    expect(
      screen.queryByRole("button", { name: "Retry saving" })
    ).not.toBeInTheDocument();
  });

  it("offers the retry for a cached deploy refused for another account", async () => {
    localStorage.setItem(
      `deploy-result-${LAB_KEY.toBase58().slice(0, 8)}-solana-101-lesson-1`,
      JSON.stringify({
        programId: PROGRAM_ID,
        totalChunks: 0,
        durationMs: 0,
        rentLamports: 0,
        takenBy: "user-2",
      })
    );
    renderPanel();

    await screen.findByRole("button", { name: "Retry saving" });
    expect(screen.getByRole("alert")).not.toHaveTextContent(
      "Recorded for another account"
    );
  });

  it("surfaces a 400 verification rejection instead of swallowing it", async () => {
    postStatus = 400;
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Deploy to Devnet" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Couldn't record this deployment"
      )
    );
    // The on-chain deploy still succeeded — the program id is shown.
    expect(screen.getByText(PROGRAM_ID)).toBeInTheDocument();
  });
});

describe("DeployPanel — the call panel", () => {
  const IDL: ProgramIdl = {
    address: PROGRAM_ID,
    metadata: { name: "first_program" },
    instructions: [
      { name: "ping", discriminator: [1, 2], accounts: [], args: [] },
    ],
  };

  async function deploy() {
    fireEvent.click(screen.getByRole("button", { name: "Deploy to Devnet" }));
    await screen.findByText("Deployment recorded");
  }

  it("is under a finished deploy, with the build's IDL and its program", async () => {
    renderPanel({ programIdl: IDL, callPanel: true });
    expect(screen.queryByTestId("call-panel")).not.toBeInTheDocument();
    await deploy();

    const panel = await screen.findByTestId("call-panel");
    expect(JSON.parse(panel.textContent!)).toEqual(IDL);
    expect(panel.dataset.program).toBe(PROGRAM_ID);
  });

  it("is still there after a reload, which has no build", async () => {
    const first = renderPanel({ programIdl: IDL, callPanel: true });
    await deploy();
    first.unmount();

    renderPanel({ callPanel: true });
    const panel = await screen.findByTestId("call-panel");
    expect(panel.dataset.program).toBe(PROGRAM_ID);
  });

  it("uses the IDL of the program that was deployed, not of a build made meanwhile", async () => {
    let finish: (result: unknown) => void = () => {};
    h.deployProgram.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const view = renderPanel({ programIdl: IDL, callPanel: true });
    fireEvent.click(screen.getByRole("button", { name: "Deploy to Devnet" }));
    await waitFor(() => expect(h.deployProgram).toHaveBeenCalled());

    const nextBuild = { ...IDL, address: LAB_KEY.toBase58() };
    view.rerender(
      <NextIntlClientProvider locale="en" messages={messages}>
        <DeployPanel
          buildUuid="build-uuid-456"
          lessonId="lesson-1"
          courseSlug="solana-101"
          courseId="course-solana-101"
          programIdl={nextBuild}
          callPanel
        />
      </NextIntlClientProvider>
    );
    finish({
      programId: PROGRAM_ID,
      programIdPubkey: new PublicKey(PROGRAM_ID),
      totalChunks: 0,
      durationMs: 0,
      rentLamports: 0,
    });

    const panel = await screen.findByTestId("call-panel");
    expect(JSON.parse(panel.textContent!)).toEqual(IDL);
  });

  it.each([
    ["the build gave no IDL", { programIdl: null, callPanel: true }],
    [
      "the IDL is another program's",
      {
        programIdl: { ...IDL, address: LAB_KEY.toBase58() },
        callPanel: true,
      },
    ],
    [
      "the lesson has its own program explorer",
      { programIdl: IDL, callPanel: false },
    ],
  ])("is not there when %s", async (_name, props) => {
    renderPanel(props);
    await deploy();
    // Long enough for the lazy panel to load, had there been one.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("call-panel")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("goes when the next deploy has no IDL", async () => {
    const first = renderPanel({ programIdl: IDL, callPanel: true });
    await deploy();
    first.unmount();
    localStorage.removeItem(
      `deploy-result-${LAB_KEY.toBase58().slice(0, 8)}-solana-101-lesson-1`
    );

    renderPanel({ programIdl: null, callPanel: true });
    await deploy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("call-panel")).not.toBeInTheDocument();
  });
});
