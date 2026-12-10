// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { Keypair, PublicKey } from "@solana/web3.js";
import messages from "@/messages/en.json";
import { GenericProgramExplorer } from "../generic-program-explorer";

const WALLET = Keypair.generate().publicKey;
const PROGRAM_ID = "GDDMwNyyx8uB6zrqwBFHjLLG3TBYk2F8Az4yrQC5RzMp";
const COURSE_SLUG = "btc-to-sol-evolution";
const SIGNATURE = "5".repeat(88);

const IDL = JSON.stringify({
  address: PROGRAM_ID,
  metadata: { name: "ping_program", version: "0.1.0", spec: "0.1.0" },
  instructions: [
    {
      name: "ping",
      discriminator: [1, 2, 3, 4, 5, 6, 7, 8],
      accounts: [{ name: "signer", signer: true, writable: false }],
      args: [],
    },
  ],
  accounts: [],
  types: [],
});

const h = vi.hoisted(() => ({
  signTransaction: vi.fn(),
  hasKey: true,
  walletSign: vi.fn(),
  openWalletModal: vi.fn(),
  disconnect: vi.fn(),
  select: vi.fn(),
  getAccountInfo: vi.fn(),
  sendRawTransaction: vi.fn(),
}));

// The lab key signs. `LabKeyNote` reads the same hook.
vi.mock("@/hooks/use-lab-key", () => ({
  useLabKey: () => ({
    status: h.hasKey ? "ready" : "missing",
    signer: h.hasKey
      ? {
          publicKey: WALLET,
          signTransaction: h.signTransaction,
          signAllTransactions: vi.fn(),
          signMessage: vi.fn(),
        }
      : null,
    address: h.hasKey ? WALLET.toBase58() : null,
    create: vi.fn(),
    forget: vi.fn(),
  }),
}));

// The lab connection. The wallet-adapter mock below has no
// `useConnection`: a call on the app connection fails the test.
vi.mock("@/lib/solana/lab-connection", () => ({
  useLabConnection: () => ({
    connection: {
      getLatestBlockhash: async () => ({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 1,
      }),
      sendRawTransaction: h.sendRawTransaction,
      confirmTransaction: vi.fn(),
      getTransaction: vi.fn(),
      getAccountInfo: h.getAccountInfo,
    },
  }),
}));

// The lab's devnet check passes here; deploy-lab-connection.test.tsx covers it.
vi.mock("@/hooks/use-lab-devnet-guard", () => {
  const guard = { status: "devnet", ensureDevnet: async () => true };
  return { useLabDevnetGuard: () => guard };
});

// A connected extension wallet. The explorer must not sign with it.
vi.mock("@solana/wallet-adapter-react", () => ({
  useWallet: () => ({
    publicKey: Keypair.generate().publicKey,
    signTransaction: h.walletSign,
    signAllTransactions: h.walletSign,
    sendTransaction: h.walletSign,
    disconnect: h.disconnect,
    wallet: null,
    select: h.select,
  }),
}));

vi.mock("@solana/wallet-adapter-react-ui", () => ({
  useWalletModal: () => ({ setVisible: h.openWalletModal }),
}));

function renderExplorer(idlJson: string = IDL, programId?: string) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <GenericProgramExplorer
        idlJson={idlJson}
        courseSlug={COURSE_SLUG}
        courseId="course-btc-to-sol"
        programId={programId}
      />
    </NextIntlClientProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(
    `program-${WALLET.toBase58().slice(0, 8)}-${COURSE_SLUG}`,
    PROGRAM_ID
  );
  h.signTransaction.mockReset();
  h.walletSign.mockReset();
  h.openWalletModal.mockReset();
  h.disconnect.mockReset();
  h.select.mockReset();
  h.getAccountInfo.mockReset();
  h.getAccountInfo.mockResolvedValue(null);
  h.sendRawTransaction.mockReset();
  h.sendRawTransaction.mockResolvedValue(SIGNATURE);
  h.hasKey = true;
  // jsdom has no scrollIntoView. The history list calls it after a call.
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ deployed: false }) }))
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GenericProgramExplorer — the lab key signs", () => {
  it("asks the lab key, not the connected wallet, to sign a call", async () => {
    h.signTransaction.mockRejectedValue(new Error("stop after signing"));

    renderExplorer();

    fireEvent.click(await screen.findByText("Ping"));
    fireEvent.click(await screen.findByRole("button", { name: /Execute/ }));

    expect(await screen.findByText("stop after signing")).toBeInTheDocument();
    expect(h.signTransaction).toHaveBeenCalledTimes(1);
    const tx = h.signTransaction.mock.calls[0]?.[0] as {
      feePayer?: { toBase58: () => string };
    };
    expect(tx.feePayer?.toBase58()).toBe(WALLET.toBase58());
    expect(h.walletSign).not.toHaveBeenCalled();
  });

  it("shows a failure that reads like a wallet fault as an error, and leaves the wallet alone", async () => {
    h.signTransaction.mockRejectedValue(new Error("Wallet not ready"));

    renderExplorer();

    fireEvent.click(await screen.findByText("Ping"));
    fireEvent.click(await screen.findByRole("button", { name: /Execute/ }));

    expect(await screen.findByText("Wallet not ready")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Reconnect Wallet" })
    ).not.toBeInTheDocument();
    expect(h.disconnect).not.toHaveBeenCalled();
    expect(h.select).not.toHaveBeenCalled();
    expect(h.openWalletModal).not.toHaveBeenCalled();
  });

  it("offers a new lab key, not a wallet connection, when there is no key", async () => {
    h.hasKey = false;
    localStorage.setItem(`program-${COURSE_SLUG}`, PROGRAM_ID);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ deployed: true, programId: PROGRAM_ID }),
      }))
    );

    renderExplorer();

    expect(
      await screen.findByRole("button", { name: "Create a new lab key" })
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Connect Wallet" })
    ).not.toBeInTheDocument();
    expect(h.openWalletModal).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// IDLs in the format Anchor 0.30 and later emit
// ---------------------------------------------------------------------------

const VAULT_SEED = [118, 97, 117, 108, 116]; // "vault"
const VAULT_DISC = [228, 196, 82, 165, 98, 210, 235, 152];
const RECEIPT_DISC = [39, 154, 73, 106, 80, 102, 145, 153];
const OWNER = Keypair.generate().publicKey;
const NO_ACCOUNT_DATA = "No account data to show.";

const VAULT_ACCOUNTS = [
  {
    name: "vault",
    writable: true,
    pda: {
      seeds: [
        { kind: "const", value: VAULT_SEED },
        { kind: "account", path: "user" },
      ],
    },
  },
  { name: "user", writable: true, signer: true },
];

const VAULT_STATE_TYPE = {
  name: "VaultState",
  type: {
    kind: "struct",
    fields: [
      { name: "owner", type: "pubkey" },
      { name: "balance", type: "u64" },
      { name: "bump", type: "u8" },
    ],
  },
};

const RECEIPT_TYPE = {
  name: "Receipt",
  type: { kind: "struct", fields: [{ name: "total", type: "u64" }] },
};

// The first entry of `types` is an argument struct, not an account.
const DEPOSIT_PARAMS_TYPE = {
  name: "DepositParams",
  type: { kind: "struct", fields: [{ name: "memo", type: "string" }] },
};

function vaultIdl(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    address: PROGRAM_ID,
    metadata: { name: "vault_program", version: "0.1.0", spec: "0.1.0" },
    instructions: [
      {
        name: "initialize_vault",
        discriminator: [48, 191, 163, 44, 71, 129, 63, 164],
        accounts: VAULT_ACCOUNTS,
        args: [],
      },
    ],
    accounts: [
      { name: "Receipt", discriminator: RECEIPT_DISC },
      { name: "VaultState", discriminator: VAULT_DISC },
    ],
    types: [DEPOSIT_PARAMS_TYPE, RECEIPT_TYPE, VAULT_STATE_TYPE],
    ...overrides,
  });
}

function u64(value: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
}

function vaultStateData(balance: number): Buffer {
  return Buffer.concat([
    Buffer.from(VAULT_DISC),
    OWNER.toBuffer(),
    u64(balance),
    Buffer.from([254]),
  ]);
}

/** The lab key signs, and the call confirms. */
function confirmCalls() {
  h.signTransaction.mockResolvedValue({ serialize: () => Buffer.alloc(0) });
}

async function execute(instructionTitle: string) {
  fireEvent.click(await screen.findByText(instructionTitle));
  fireEvent.click(await screen.findByRole("button", { name: /Execute/ }));
}

// The panel reads the account 1.5 seconds after the call confirms.
const AFTER_READ = { timeout: 4000 };

describe("GenericProgramExplorer — pubkey arguments", () => {
  const SET_OWNER_DISC = [9, 8, 7, 6, 5, 4, 3, 2];
  const idlWithArg = (type: string) =>
    JSON.stringify({
      address: PROGRAM_ID,
      metadata: { name: "owner_program", version: "0.1.0", spec: "0.1.0" },
      instructions: [
        {
          name: "set_owner",
          discriminator: SET_OWNER_DISC,
          accounts: [{ name: "signer", signer: true }],
          args: [{ name: "new_owner", type }],
        },
      ],
      accounts: [],
      types: [],
    });

  it("offers the address field and the wallet shortcut for a pubkey arg", async () => {
    renderExplorer(idlWithArg("pubkey"));

    fireEvent.click(await screen.findByText("Set Owner"));

    const input = await screen.findByPlaceholderText("Base58 address...");
    fireEvent.click(screen.getByRole("button", { name: "My wallet" }));
    expect(input).toHaveValue(WALLET.toBase58());
  });

  it("sends a pubkey arg as 32 bytes", async () => {
    h.signTransaction.mockRejectedValue(new Error("stop after signing"));
    renderExplorer(idlWithArg("pubkey"));

    fireEvent.click(await screen.findByText("Set Owner"));
    fireEvent.change(await screen.findByRole("textbox"), {
      target: { value: OWNER.toBase58() },
    });
    fireEvent.click(screen.getByRole("button", { name: /Execute/ }));

    expect(await screen.findByText("stop after signing")).toBeInTheDocument();
    const tx = h.signTransaction.mock.calls[0]?.[0] as {
      instructions: { data: Buffer }[];
    };
    expect(Buffer.from(tx.instructions[0]!.data).toString("hex")).toBe(
      Buffer.concat([Buffer.from(SET_OWNER_DISC), OWNER.toBuffer()]).toString(
        "hex"
      )
    );
  });
});

describe("GenericProgramExplorer — PDA with an arg seed", () => {
  it("asks for the address instead of showing a derived one", async () => {
    renderExplorer(
      JSON.stringify({
        address: PROGRAM_ID,
        metadata: { name: "notes", version: "0.1.0", spec: "0.1.0" },
        instructions: [
          {
            name: "create_note",
            discriminator: [1, 2, 3, 4, 5, 6, 7, 8],
            accounts: [
              {
                name: "note",
                writable: true,
                pda: {
                  seeds: [
                    { kind: "const", value: [110, 111, 116, 101] },
                    { kind: "arg", path: "id" },
                  ],
                },
              },
              { name: "user", writable: true, signer: true },
            ],
            args: [{ name: "id", type: "u64" }],
          },
        ],
        accounts: [],
        types: [],
      })
    );

    fireEvent.click(await screen.findByText("Create Note"));

    expect(
      await screen.findByPlaceholderText("PublicKey...")
    ).toBeInTheDocument();
    expect(screen.queryByText("note (PDA)")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Execute/ })).toBeDisabled();
  });
});

describe("GenericProgramExplorer — account data after a call", () => {
  it("decodes the account with the type its discriminator names", async () => {
    confirmCalls();
    h.getAccountInfo.mockResolvedValue({ data: vaultStateData(42) });
    renderExplorer(vaultIdl());

    await execute("Initialize Vault");

    expect(
      await screen.findByText("VaultState", undefined, AFTER_READ)
    ).toBeInTheDocument();
    expect(screen.getByText("42")).toBeInTheDocument();
    expect(screen.getByText("254")).toBeInTheDocument();
    expect(screen.queryByText(NO_ACCOUNT_DATA)).not.toBeInTheDocument();

    const [expected] = PublicKey.findProgramAddressSync(
      [Buffer.from(VAULT_SEED), WALLET.toBuffer()],
      new PublicKey(PROGRAM_ID)
    );
    const read = h.getAccountInfo.mock.calls[0]?.[0] as PublicKey;
    expect(read.toBase58()).toBe(expected.toBase58());
  });

  it("decodes an account when the IDL names instructions in camelCase and flags accounts with isMut and isSigner", async () => {
    confirmCalls();
    h.getAccountInfo.mockResolvedValue({ data: vaultStateData(7) });
    renderExplorer(
      vaultIdl({
        instructions: [
          {
            name: "initializeVault",
            discriminator: [48, 191, 163, 44, 71, 129, 63, 164],
            accounts: [
              { ...VAULT_ACCOUNTS[0], writable: undefined, isMut: true },
              { name: "user", isMut: true, isSigner: true },
            ],
            args: [],
          },
        ],
        accounts: [{ name: "VaultState", discriminator: VAULT_DISC }],
        types: [VAULT_STATE_TYPE],
      })
    );

    await execute("Initialize Vault");

    expect(
      await screen.findByText("VaultState", undefined, AFTER_READ)
    ).toBeInTheDocument();
    expect(screen.getByText("7")).toBeInTheDocument();
  });

  it("says there is no account data when no account type matches", async () => {
    confirmCalls();
    h.getAccountInfo.mockResolvedValue({
      data: Buffer.concat([Buffer.from([1, 1, 1, 1, 1, 1, 1, 1]), u64(5)]),
    });
    renderExplorer(vaultIdl());

    await execute("Initialize Vault");

    expect(
      await screen.findByText(NO_ACCOUNT_DATA, undefined, AFTER_READ)
    ).toBeInTheDocument();
    expect(screen.getByText("confirmed")).toBeInTheDocument();
  });

  it("says there is no account data when the account data is too short to decode", async () => {
    confirmCalls();
    h.getAccountInfo.mockResolvedValue({ data: Buffer.from(VAULT_DISC) });
    renderExplorer(vaultIdl());

    await execute("Initialize Vault");

    expect(
      await screen.findByText(NO_ACCOUNT_DATA, undefined, AFTER_READ)
    ).toBeInTheDocument();
  });

  it("says there is no account data when the account does not exist", async () => {
    confirmCalls();
    h.getAccountInfo.mockResolvedValue(null);
    renderExplorer(vaultIdl());

    await execute("Initialize Vault");

    expect(
      await screen.findByText(NO_ACCOUNT_DATA, undefined, AFTER_READ)
    ).toBeInTheDocument();
  });

  it("says there is no account data when the read fails", async () => {
    confirmCalls();
    h.getAccountInfo.mockRejectedValue(new Error("read failed"));
    renderExplorer(vaultIdl());

    await execute("Initialize Vault");

    expect(
      await screen.findByText(NO_ACCOUNT_DATA, undefined, AFTER_READ)
    ).toBeInTheDocument();
    expect(screen.queryByText("read failed")).not.toBeInTheDocument();
  });

  it("says there is no account data when the IDL has no account types", async () => {
    confirmCalls();
    h.getAccountInfo.mockResolvedValue({ data: vaultStateData(42) });
    renderExplorer(vaultIdl({ accounts: [], types: [] }));

    await execute("Initialize Vault");

    expect(
      await screen.findByText(NO_ACCOUNT_DATA, undefined, AFTER_READ)
    ).toBeInTheDocument();
  });

  it("says there is no account data when the call writes to no account", async () => {
    confirmCalls();
    renderExplorer();

    await execute("Ping");

    expect(await screen.findByText(NO_ACCOUNT_DATA)).toBeInTheDocument();
    expect(h.getAccountInfo).not.toHaveBeenCalled();
  });

  it("keeps the decoded account when a later call writes to no account", async () => {
    confirmCalls();
    h.getAccountInfo.mockResolvedValue({ data: vaultStateData(42) });
    const base = JSON.parse(vaultIdl()) as { instructions: unknown[] };
    renderExplorer(
      vaultIdl({
        instructions: [
          ...base.instructions,
          {
            name: "ping",
            discriminator: [1, 2, 3, 4, 5, 6, 7, 8],
            accounts: [{ name: "signer", signer: true }],
            args: [],
          },
        ],
      })
    );

    await execute("Initialize Vault");
    await screen.findByText("VaultState", undefined, AFTER_READ);

    fireEvent.click(screen.getByText("Ping"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Execute Ping" })
    );

    await vi.waitFor(() =>
      expect(screen.getAllByText("confirmed")).toHaveLength(2)
    );
    expect(screen.getByText("VaultState")).toBeInTheDocument();
    expect(screen.queryByText(NO_ACCOUNT_DATA)).not.toBeInTheDocument();
  });

  it("shows no account data section before the first call", async () => {
    renderExplorer(vaultIdl());

    await screen.findByText("Initialize Vault");

    expect(screen.queryByText(NO_ACCOUNT_DATA)).not.toBeInTheDocument();
    expect(screen.queryByText("Account Data")).not.toBeInTheDocument();
  });
});

describe("GenericProgramExplorer — a program of its own", () => {
  // The program the IDL was made for. The learner's latest deploy in the
  // course (`PROGRAM_ID`, in storage) is another one.
  const OWN_PROGRAM_ID = Keypair.generate().publicKey.toBase58();

  interface SentTx {
    instructions: {
      programId: PublicKey;
      keys: { pubkey: PublicKey }[];
    }[];
  }

  /** The instruction of the last call the lab key was asked to sign. */
  function lastCall() {
    const tx = h.signTransaction.mock.calls.at(-1)?.[0] as SentTx;
    return tx.instructions[0]!;
  }

  it("calls that program, and does not ask the server which one", async () => {
    h.signTransaction.mockRejectedValue(new Error("stop after signing"));
    renderExplorer(IDL, OWN_PROGRAM_ID);

    await execute("Ping");

    expect(await screen.findByText("stop after signing")).toBeInTheDocument();
    expect(lastCall().programId.toBase58()).toBe(OWN_PROGRAM_ID);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("makes new account keys for a new program", async () => {
    h.signTransaction.mockRejectedValue(new Error("stop after signing"));
    const idl = vaultIdl({
      instructions: [
        {
          name: "create",
          discriminator: [1, 2, 3, 4, 5, 6, 7, 8],
          accounts: [{ name: "counter", writable: true, signer: true }],
          args: [],
        },
      ],
    });
    const keys: string[] = [];
    for (const id of [OWN_PROGRAM_ID, OWN_PROGRAM_ID, PROGRAM_ID]) {
      const { unmount } = renderExplorer(idl, id);
      await execute("Create");
      await screen.findByText("stop after signing");
      keys.push(lastCall().keys[0]!.pubkey.toBase58());
      unmount();
    }
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});

describe("GenericProgramExplorer — an instruction the panel cannot call", () => {
  const CANNOT_CALL = messages.deploy.explorer.cannotCall;
  const idlWithArgs = (...types: unknown[]) =>
    vaultIdl({
      instructions: [
        {
          name: "configure",
          discriminator: [1, 2, 3, 4, 5, 6, 7, 8],
          accounts: [{ name: "user", signer: true }],
          args: types.map((type, i) => ({ name: `arg_${i}`, type })),
        },
      ],
    });

  it.each([
    [{ option: "bool" }],
    [{ vec: "u8" }],
    [{ array: ["u16", 2] }],
    [{ defined: { name: "VaultState" } }],
    ["bytes"],
    ["f64"],
  ])("has no form for an instruction that takes %j", async (type) => {
    renderExplorer(idlWithArgs("u64", type));

    fireEvent.click(await screen.findByText("Configure"));

    expect(await screen.findByText(CANNOT_CALL)).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Execute/ })
    ).not.toBeInTheDocument();
  });

  it("has no form for an instruction with a group of accounts, and keeps the others", async () => {
    const group = {
      name: "shared",
      accounts: [{ name: "user", signer: true }],
    };
    const instruction = { discriminator: [1, 2], args: [] };
    renderExplorer(
      vaultIdl({
        instructions: [
          { ...instruction, name: "grouped", accounts: [group] },
          { ...instruction, name: "plain", accounts: group.accounts },
        ],
      })
    );

    fireEvent.click(await screen.findByText("Grouped"));
    expect(await screen.findByText(CANNOT_CALL)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Execute/ })
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Plain"));
    expect(screen.queryByText(CANNOT_CALL)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Execute/ })).toBeEnabled();
  });

  it("has a form when one line of text holds each value", async () => {
    renderExplorer(
      idlWithArgs("u8", "i64", "u128", "bool", "string", "pubkey")
    );

    fireEvent.click(await screen.findByText("Configure"));

    expect(await screen.findAllByRole("textbox")).toHaveLength(5);
    expect(screen.getByRole("button", { name: /Execute/ })).toBeEnabled();
  });
});
