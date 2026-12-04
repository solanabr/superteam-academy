/* eslint-disable import/order -- vi.mock factories are hoisted above imports. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Keypair,
  SendTransactionError,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import type { Connection, PublicKey } from "@solana/web3.js";
import { ProgramError } from "@coral-xyz/anchor";
import bs58 from "bs58";

const h = vi.hoisted(() => ({
  record: vi.fn<(...args: unknown[]) => Promise<void>>(),
  estimate: vi.fn<(...args: unknown[]) => Promise<number>>(),
}));

vi.mock("server-only", () => ({}));
vi.mock(
  "@/lib/platform-spend/budget",
  () => import("@/lib/platform-spend/__tests__/budget-pass-through")
);
vi.mock("@/lib/platform-spend/ledger", () => ({ recordPlatformTx: h.record }));
vi.mock("../priority-fee", () => ({ estimatePriorityFee: h.estimate }));

import { sendPlatformTransaction } from "../platform-tx";

const sponsor = Keypair.generate();
const backend = Keypair.generate();
const program = Keypair.generate().publicKey;
const BLOCKHASH = bs58.encode(Buffer.alloc(32, 3));

const writableAccount = Keypair.generate().publicKey;

function buildTx(): Transaction {
  return new Transaction().add(
    new TransactionInstruction({
      programId: program,
      keys: [
        { pubkey: backend.publicKey, isSigner: true, isWritable: false },
        { pubkey: writableAccount, isSigner: false, isWritable: true },
      ],
      data: Buffer.from([0]),
    })
  );
}

function fakeConnection() {
  const conn = {
    getLatestBlockhash: vi.fn(async () => ({
      blockhash: BLOCKHASH,
      lastValidBlockHeight: 900,
    })),
    sendRawTransaction: vi.fn(async () => "ignored"),
    confirmTransaction: vi.fn(async () => ({ value: { err: null } })),
    getTransaction: vi.fn(async () => null as unknown),
  };
  return { conn, connection: conn as unknown as Connection };
}

const context = {
  action: "complete_lesson" as const,
  wallet: "LearnerWallet",
  courseId: "course-x",
};

beforeEach(() => {
  h.record.mockReset();
  h.record.mockResolvedValue(undefined);
  h.estimate.mockReset();
  h.estimate.mockResolvedValue(25_000);
});

describe("sendPlatformTransaction", () => {
  it("puts the compute budget first, priced on the accounts the tx writes", async () => {
    const { connection } = fakeConnection();
    const tx = buildTx();

    await sendPlatformTransaction(connection, tx, {
      feePayer: { keypair: sponsor, role: "sponsor" },
      signers: [backend],
      computeUnits: 80_000,
      context,
    });

    const [limitIx, priceIx, programIx] = tx.instructions;
    expect(tx.instructions).toHaveLength(3);
    expect(limitIx!.programId.equals(ComputeBudgetProgram.programId)).toBe(
      true
    );
    expect(
      ComputeBudgetInstruction.decodeSetComputeUnitLimit(limitIx!)
    ).toEqual({ units: 80_000 });
    expect(
      ComputeBudgetInstruction.decodeSetComputeUnitPrice(priceIx!).microLamports
    ).toBe(25_000n);
    expect(programIx!.programId.equals(program)).toBe(true);
    // Fee payer first, then the instruction's writable accounts.
    const [, accounts] = h.estimate.mock.calls[0] as [unknown, PublicKey[]];
    expect(accounts.map((a) => a.toBase58())).toEqual([
      sponsor.publicKey.toBase58(),
      writableAccount.toBase58(),
    ]);
    // Signed over the budgeted message.
    expect(tx.verifySignatures()).toBe(true);
  });

  it("makes the sponsor the fee payer and records the send in the ledger", async () => {
    const { conn, connection } = fakeConnection();
    const tx = buildTx();

    const signature = await sendPlatformTransaction(connection, tx, {
      feePayer: { keypair: sponsor, role: "sponsor" },
      signers: [backend],
      computeUnits: 80_000,
      context,
    });

    expect(tx.feePayer?.equals(sponsor.publicKey)).toBe(true);
    // The fee payer's signature is the transaction id.
    expect(signature).toBe(bs58.encode(tx.signatures[0]!.signature!));
    expect(tx.signatures[0]!.publicKey.equals(sponsor.publicKey)).toBe(true);
    expect(tx.verifySignatures()).toBe(true);
    expect(conn.confirmTransaction).toHaveBeenCalledWith(
      { signature, blockhash: BLOCKHASH, lastValidBlockHeight: 900 },
      "confirmed"
    );
    expect(h.record).toHaveBeenCalledWith({
      ...context,
      signature,
      payer: sponsor.publicKey.toBase58(),
      payerRole: "sponsor",
      lastValidBlockHeight: 900,
    });
  });

  it("signs once when the fee payer is also a required signer (devnet fallback)", async () => {
    const { connection } = fakeConnection();
    const tx = buildTx();

    await sendPlatformTransaction(connection, tx, {
      feePayer: { keypair: backend, role: "backend" },
      signers: [backend],
      computeUnits: 80_000,
      context,
    });

    expect(tx.signatures).toHaveLength(1);
    expect(tx.verifySignatures()).toBe(true);
  });

  it("does not record a broadcast the node refused: it cost nothing", async () => {
    const { conn, connection } = fakeConnection();
    const refusal = new SendTransactionError({
      action: "simulate",
      signature: "",
      transactionMessage: "Transaction simulation failed",
      logs: ["Program log: nope"],
    });
    conn.sendRawTransaction.mockRejectedValue(refusal);

    await expect(
      sendPlatformTransaction(connection, buildTx(), {
        feePayer: { keypair: sponsor, role: "sponsor" },
        signers: [backend],
        computeUnits: 80_000,
        context,
      })
    ).rejects.toBe(refusal);
    expect(h.record).not.toHaveBeenCalled();
    expect(conn.confirmTransaction).not.toHaveBeenCalled();
  });

  it("records an ambiguous send failure, since the transaction may still land", async () => {
    const { conn, connection } = fakeConnection();
    const transport = new Error("ECONNRESET");
    conn.sendRawTransaction.mockRejectedValue(transport);

    await expect(
      sendPlatformTransaction(connection, buildTx(), {
        feePayer: { keypair: sponsor, role: "sponsor" },
        signers: [backend],
        computeUnits: 80_000,
        context,
      })
    ).rejects.toBe(transport);
    expect(h.record).toHaveBeenCalledTimes(1);
  });

  it("surfaces an on-chain failure with its program logs, and still records it", async () => {
    const { conn, connection } = fakeConnection();
    conn.confirmTransaction.mockResolvedValue({
      value: { err: { InstructionError: [0, { Custom: 6003 }] } },
    } as never);
    conn.getTransaction.mockResolvedValue({
      meta: { logMessages: ["Program failed: custom program error: 0x1773"] },
    });

    const err = await sendPlatformTransaction(connection, buildTx(), {
      feePayer: { keypair: sponsor, role: "sponsor" },
      signers: [backend],
      computeUnits: 80_000,
      context,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SendTransactionError);
    expect((err as SendTransactionError).logs).toEqual([
      "Program failed: custom program error: 0x1773",
    ]);
    expect(h.record).toHaveBeenCalledTimes(1);
  });

  it("translates failures through the IDL like Anchor's .rpc() does", async () => {
    const { conn, connection } = fakeConnection();
    conn.sendRawTransaction.mockRejectedValue(
      new SendTransactionError({
        action: "simulate",
        signature: "",
        transactionMessage:
          "Transaction simulation failed: custom program error: 0x1773",
        logs: [`Program ${program.toBase58()} invoke [1]`],
      })
    );

    const err = await sendPlatformTransaction(connection, buildTx(), {
      feePayer: { keypair: sponsor, role: "sponsor" },
      signers: [backend],
      computeUnits: 80_000,
      context,
      idlErrors: new Map([[6003, "Lesson already completed"]]),
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ProgramError);
    expect((err as ProgramError).code).toBe(6003);
    expect((err as ProgramError).msg).toBe("Lesson already completed");
  });
});

describe("sendPlatformTransaction — daily spend cap and balance floor", () => {
  async function budget() {
    const mod = await import("@/lib/platform-spend/budget");
    return {
      reserve: vi.mocked(mod.reservePlatformSpend),
      release: vi.mocked(mod.releasePlatformSpend),
    };
  }

  beforeEach(async () => {
    const { reserve, release } = await budget();
    reserve.mockClear();
    release.mockClear();
  });

  it("books the fee and the rent for the action's kind before it signs", async () => {
    const { reserve } = await budget();
    const { conn, connection } = fakeConnection();
    const tx = buildTx();

    await sendPlatformTransaction(connection, tx, {
      feePayer: { keypair: sponsor, role: "sponsor" },
      signers: [backend],
      computeUnits: 150_000,
      context: { action: "achievement", wallet: "LearnerWallet" },
      rentLamports: 5_000_000,
      rentPayers: [backend.publicKey],
    });

    expect(reserve).toHaveBeenCalledTimes(1);
    const [, request] = reserve.mock.calls[0]!;
    // Two signatures, plus 150k CU at 25,000 micro-lamports, plus the rent.
    expect(request.kind).toBe("achievement");
    expect(request.lamports).toBe(2 * 5_000 + 3_750 + 5_000_000);
    expect(request.payers.map((p) => p.toBase58())).toEqual([
      sponsor.publicKey.toBase58(),
      backend.publicKey.toBase58(),
    ]);
    // Booked before the broadcast.
    expect(reserve.mock.invocationCallOrder[0]!).toBeLessThan(
      conn.sendRawTransaction.mock.invocationCallOrder[0]!
    );
  });

  it("signs and sends nothing when the cap or the floor refuses", async () => {
    const { reserve } = await budget();
    const { PlatformSpendRefusedError } =
      await import("@/lib/platform-spend/spend-cost");
    reserve.mockRejectedValueOnce(
      new PlatformSpendRefusedError("complete_lesson", "cap")
    );
    const { conn, connection } = fakeConnection();
    const tx = buildTx();

    await expect(
      sendPlatformTransaction(connection, tx, {
        feePayer: { keypair: sponsor, role: "sponsor" },
        signers: [backend],
        computeUnits: 80_000,
        context,
      })
    ).rejects.toBeInstanceOf(PlatformSpendRefusedError);
    expect(tx.signature).toBeNull();
    expect(conn.sendRawTransaction).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });

  it("returns the hold when the node refuses the broadcast", async () => {
    const { release } = await budget();
    const { conn, connection } = fakeConnection();
    conn.sendRawTransaction.mockRejectedValue(
      new SendTransactionError({
        action: "simulate",
        signature: "",
        transactionMessage: "Transaction simulation failed",
        logs: [],
      })
    );

    await expect(
      sendPlatformTransaction(connection, buildTx(), {
        feePayer: { keypair: sponsor, role: "sponsor" },
        signers: [backend],
        computeUnits: 80_000,
        context,
      })
    ).rejects.toBeInstanceOf(SendTransactionError);
    expect(release).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "complete_lesson" })
    );
  });

  it("returns the hold when beforeSend stops the send", async () => {
    const { release } = await budget();
    const { conn, connection } = fakeConnection();

    await expect(
      sendPlatformTransaction(connection, buildTx(), {
        feePayer: { keypair: sponsor, role: "sponsor" },
        computeUnits: 50_000,
        context: { action: "xp_account_fund", wallet: "LearnerWallet" },
        beforeSend: async () => {
          throw new Error("slot taken");
        },
      })
    ).rejects.toThrow("slot taken");
    expect(conn.sendRawTransaction).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("keeps the hold when the send may have landed", async () => {
    const { release } = await budget();
    const { conn, connection } = fakeConnection();
    conn.sendRawTransaction.mockRejectedValue(new Error("ECONNRESET"));

    await expect(
      sendPlatformTransaction(connection, buildTx(), {
        feePayer: { keypair: sponsor, role: "sponsor" },
        signers: [backend],
        computeUnits: 80_000,
        context,
      })
    ).rejects.toThrow("ECONNRESET");
    expect(release).not.toHaveBeenCalled();
  });

  it("books nothing for an action outside the learner-paid kinds", async () => {
    const { reserve } = await budget();
    const { connection } = fakeConnection();

    await sendPlatformTransaction(connection, buildTx(), {
      feePayer: { keypair: sponsor, role: "authority" },
      signers: [backend],
      computeUnits: 60_000,
      context: { action: "admin_course_write" },
    });
    expect(reserve).not.toHaveBeenCalled();
  });
});
