// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { Keypair, LAMPORTS_PER_SOL, type PublicKey } from "@solana/web3.js";
import messages from "@/messages/en.json";
import { WalletFundingCard } from "../wallet-funding-card";

const LAB_KEY = Keypair.generate().publicKey;

const h = vi.hoisted(() => ({
  publicKey: null as unknown,
  balanceLamports: 0,
  getBalance: vi.fn(),
  create: vi.fn(),
  labStatus: "devnet" as "devnet" | "refused",
}));

// The lab key. `LabKeyNote` inside the card reads the same hook.
vi.mock("@/hooks/use-lab-key", () => ({
  useLabKey: () => ({
    status: h.publicKey ? "ready" : "missing",
    signer: h.publicKey
      ? {
          publicKey: h.publicKey,
          signTransaction: vi.fn(),
          signAllTransactions: vi.fn(),
          signMessage: vi.fn(),
        }
      : null,
    address: h.publicKey ? (h.publicKey as PublicKey).toBase58() : null,
    create: h.create,
    forget: vi.fn(),
  }),
}));

// The lab connection. The wallet-adapter mock below has no
// `useConnection`: a call on the app connection fails the test.
vi.mock("@/lib/solana/lab-connection", () => {
  // One object, like the real provider's context value.
  const connection = { getBalance: h.getBalance };
  return { useLabConnection: () => ({ connection }) };
});

// The lab's devnet check passes here; deploy-lab-connection.test.tsx covers it.
vi.mock("@/hooks/use-lab-devnet-guard", () => ({
  useLabDevnetGuard: () => ({
    status: h.labStatus,
    ensureDevnet: async () => true,
  }),
}));

vi.mock("@solana/wallet-adapter-react", () => ({}));

function renderCard(props?: {
  requiredLamports?: number;
  onBalance?: (lamports: number) => void;
}) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <WalletFundingCard {...props} />
    </NextIntlClientProvider>
  );
}

beforeEach(() => {
  h.publicKey = LAB_KEY;
  h.balanceLamports = 0;
  h.labStatus = "devnet";
  h.getBalance.mockReset();
  h.getBalance.mockImplementation(async () => h.balanceLamports);
  setVisibility("visible");
});

afterEach(() => {
  vi.useRealTimers();
});

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
}

/** The learner comes back to the lesson tab, or leaves it. */
async function switchTab(state: "visible" | "hidden") {
  setVisibility(state);
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

describe("WalletFundingCard", () => {
  it("shows the lab key's full address, with no wallet connected", async () => {
    renderCard();
    expect(await screen.findByText("Fund Your Wallet")).toBeInTheDocument();
    expect(screen.getByTestId("lab-key-address").textContent).toBe(
      LAB_KEY.toBase58()
    );
    expect(
      screen.getByText(
        "This is a throwaway devnet key. It holds nothing of value and is never used on mainnet."
      )
    ).toBeInTheDocument();
  });

  it("shows the lab key's devnet balance", async () => {
    h.balanceLamports = 1.25 * LAMPORTS_PER_SOL;
    renderCard();
    expect(await screen.findByText("1.25 SOL")).toBeInTheDocument();
  });

  it("needs nothing more once the balance is ready, without an estimate", async () => {
    h.balanceLamports = 4.98 * LAMPORTS_PER_SOL;
    renderCard();
    expect(
      await screen.findByText("Ready for deployment!")
    ).toBeInTheDocument();
    expect(
      screen.getByText("Still needed").nextElementSibling
    ).toHaveTextContent("0.00 SOL");
  });

  it("copies the full address", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderCard();
    fireEvent.click(
      await screen.findByRole("button", { name: "Copy address" })
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(LAB_KEY.toBase58())
    );
  });

  it("offers a new key, and no funding, when the key was forgotten", async () => {
    h.publicKey = null;
    renderCard();
    fireEvent.click(
      await screen.findByRole("button", { name: "Create a new lab key" })
    );
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("link", {
        name: "Get test SOL at faucet.solana.com",
      })
    ).not.toBeInTheDocument();
  });

  it("offers the faucet page as the one way to fund, with no airdrop button", async () => {
    renderCard();

    expect(
      await screen.findByRole("link", {
        name: "Get test SOL at faucet.solana.com",
      })
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /airdrop/i })
    ).not.toBeInTheDocument();
  });

  it("measures against the deploy estimate when one is given", async () => {
    h.balanceLamports = 0.5 * LAMPORTS_PER_SOL;
    renderCard({ requiredLamports: 1.5 * LAMPORTS_PER_SOL });

    // 1.5 needed, 0.5 held — the shortfall is the estimate's, not a flat 5 SOL.
    expect(await screen.findByText("1.50 SOL")).toBeInTheDocument();
    expect(screen.getByText("0.50 SOL")).toBeInTheDocument();
    expect(screen.getByText("1.00 SOL")).toBeInTheDocument();
    expect(screen.queryByText("Ready for deployment!")).not.toBeInTheDocument();
  });

  it("reports each balance read so the panel's gate can re-evaluate", async () => {
    const onBalance = vi.fn();
    h.balanceLamports = 3 * LAMPORTS_PER_SOL;
    renderCard({ onBalance });

    await waitFor(() =>
      expect(onBalance).toHaveBeenCalledWith(3 * LAMPORTS_PER_SOL)
    );
  });

  it("links to the faucet page in a new tab, and copies the address on the click", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const open = vi.fn();
    vi.stubGlobal("open", open);

    renderCard();
    const link = await screen.findByRole("link", {
      name: "Get test SOL at faucet.solana.com",
    });
    // A plain link: the browser opens it, with no script between the click
    // and the new tab for a popup blocker to refuse.
    expect(link).toHaveAttribute("href", "https://faucet.solana.com");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");

    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    fireEvent(link, click);

    expect(click.defaultPrevented).toBe(false);
    expect(writeText).toHaveBeenCalledWith(LAB_KEY.toBase58());
    expect(open).not.toHaveBeenCalled();
    expect(
      await screen.findByText("Address copied — paste it into the faucet.")
    ).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("still links to the faucet page when the browser has no clipboard", async () => {
    Object.assign(navigator, { clipboard: undefined });
    renderCard();
    const link = await screen.findByRole("link", {
      name: "Get test SOL at faucet.solana.com",
    });

    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    fireEvent(link, click);

    expect(click.defaultPrevented).toBe(false);
    expect(link).toHaveAttribute("href", "https://faucet.solana.com");
  });

  it("reads the balance again when the learner comes back to the tab", async () => {
    renderCard();
    expect(await screen.findByText("0.00 SOL")).toBeInTheDocument();
    expect(screen.queryByText("Ready for deployment!")).not.toBeInTheDocument();

    // Funded on the faucet page, in another tab.
    await switchTab("hidden");
    h.balanceLamports = 5 * LAMPORTS_PER_SOL;
    await switchTab("visible");

    expect(
      await screen.findByText("Ready for deployment!")
    ).toBeInTheDocument();
  });

  it("keeps looking for one minute after the return, then stops", async () => {
    renderCard();
    await screen.findByText("Fund Your Wallet");
    await waitFor(() => expect(h.getBalance).toHaveBeenCalledTimes(1));

    vi.useFakeTimers();
    await switchTab("visible");
    expect(h.getBalance).toHaveBeenCalledTimes(2);

    // The transfer lands 12 s after the learner is back.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    h.balanceLamports = 5 * LAMPORTS_PER_SOL;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByText("Ready for deployment!")).toBeInTheDocument();

    // Ready: no more reads, however long the tab stays open.
    const reads = h.getBalance.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000);
    });
    expect(h.getBalance).toHaveBeenCalledTimes(reads);
  });

  it("stops after 12 reads when the balance stays short", async () => {
    renderCard();
    await screen.findByText("Fund Your Wallet");
    await waitFor(() => expect(h.getBalance).toHaveBeenCalledTimes(1));

    vi.useFakeTimers();
    await switchTab("visible");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_000);
    });

    expect(h.getBalance).toHaveBeenCalledTimes(1 + 12);
  });

  it("does not read while the tab is hidden", async () => {
    renderCard();
    await screen.findByText("Fund Your Wallet");
    await waitFor(() => expect(h.getBalance).toHaveBeenCalledTimes(1));

    vi.useFakeTimers();
    await switchTab("visible");
    await switchTab("hidden");
    const reads = h.getBalance.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(h.getBalance).toHaveBeenCalledTimes(reads);
  });

  it("reads nothing on a return while the lab is paused", async () => {
    h.labStatus = "refused";
    renderCard();
    await screen.findByText("The lab cannot reach its devnet connection");
    const reads = h.getBalance.mock.calls.length;

    vi.useFakeTimers();
    await switchTab("visible");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(70_000);
    });

    expect(h.getBalance).toHaveBeenCalledTimes(reads);
  });

  it("keeps the last balance when a background read fails", async () => {
    h.balanceLamports = 2 * LAMPORTS_PER_SOL;
    renderCard();
    expect(await screen.findByText("2.00 SOL")).toBeInTheDocument();

    h.getBalance.mockRejectedValueOnce(new Error("rpc down"));
    await switchTab("visible");

    expect(screen.getByText("2.00 SOL")).toBeInTheDocument();
  });
});
