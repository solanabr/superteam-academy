import "server-only";

import { SendTransactionError } from "@solana/web3.js";
import type {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionError,
} from "@solana/web3.js";
import { translateError } from "@coral-xyz/anchor";
import bs58 from "bs58";
import {
  recordPlatformTx,
  type SpendContext,
} from "@/lib/platform-spend/ledger";
import {
  releasePlatformSpend,
  reservePlatformSpend,
} from "@/lib/platform-spend/budget";
import {
  BUDGET_KIND_FOR_ACTION,
  txFeeLamports,
  type SpendHold,
} from "@/lib/platform-spend/spend-cost";
import type { FeePayer } from "./sponsor";
import { setComputeBudget, writableAccounts } from "./compute-budget";
import { estimatePriorityFee } from "./priority-fee";

export interface SendPlatformTxOptions {
  /** Pays the fee and signs first, so its signature is the transaction id. */
  feePayer: FeePayer;
  /** Every other required signer (backend signer, fresh asset keypairs…). */
  signers?: Keypair[];
  /**
   * Compute-unit limit for the transaction (`COMPUTE_UNIT_LIMITS`). The
   * priority fee is charged on it, so it is set per instruction kind.
   */
  computeUnits: number;
  context: SpendContext;
  /**
   * Upper bound on the rent platform keys pay in this transaction. Booked with
   * the fee against the action's daily cap before signing.
   */
  rentLamports?: number;
  /**
   * Platform keys other than the fee payer that pay that rent. Each one is
   * held to the balance floor, like the fee payer.
   */
  rentPayers?: PublicKey[];
  /**
   * The program's IDL error map. When given, failures are translated the way
   * Anchor's `.rpc()` translates them, so callers that classify AnchorError /
   * ProgramError keep working.
   */
  idlErrors?: Map<number, string>;
  /**
   * Runs once the transaction is signed and before it is broadcast, with the
   * signature it will land under. A throw stops the send. Used to reserve a
   * once-per ledger row under that signature; the ledger write after the
   * broadcast then finds the row and leaves it alone.
   */
  beforeSend?: (signed: {
    signature: string;
    lastValidBlockHeight: number;
  }) => Promise<void>;
}

/**
 * Sign, send and confirm a server-built transaction, and record it in the
 * platform spend ledger. The one send path for platform-paid transactions.
 *
 * Mirrors Anchor's `.rpc()`: fresh blockhash, preflight at `confirmed`, wait
 * for `confirmed`, and on an on-chain failure fetch the logs so the thrown
 * error carries them. Unlike `.rpc()`, the fee payer is explicit, not the
 * provider wallet.
 *
 * The ledger row is written after the broadcast, concurrently with the
 * confirmation wait, so it adds no latency. A broadcast the node refused
 * (`SendTransactionError`: preflight revert, bad signature) never reached the
 * cluster, costs nothing and is not recorded. Any other send error is
 * ambiguous, so the row is written and settlement decides.
 *
 * Prepends the compute budget: `computeUnits` as the limit and a priority fee
 * priced on the accounts the transaction writes. The fee is part of the
 * confirmed transaction's `meta.fee`, so settlement counts it with the rest.
 *
 * Before it signs, the fee and `rentLamports` are booked against the daily cap
 * for the action's spend kind, and every paying wallet is held to the balance
 * floor (lib/platform-spend/budget.ts). A refusal throws
 * PlatformSpendRefusedError with nothing signed. The hold is returned when
 * nothing reached the cluster: `beforeSend` threw, or the node refused it.
 */
export async function sendPlatformTransaction(
  connection: Connection,
  tx: Transaction,
  options: SendPlatformTxOptions
): Promise<string> {
  const {
    feePayer,
    signers = [],
    computeUnits,
    context,
    idlErrors,
    beforeSend,
    rentLamports = 0,
    rentPayers = [],
  } = options;
  const translate = (err: unknown): unknown =>
    idlErrors ? (translateError(err, idlErrors) as unknown) : err;

  const [{ blockhash, lastValidBlockHeight }, microLamports] =
    await Promise.all([
      connection.getLatestBlockhash("confirmed"),
      estimatePriorityFee(
        connection,
        writableAccounts(tx.instructions, feePayer.keypair.publicKey)
      ),
    ]);
  setComputeBudget(tx, { units: computeUnits, microLamports });
  tx.feePayer = feePayer.keypair.publicKey;
  tx.recentBlockhash = blockhash;

  const kind = BUDGET_KIND_FOR_ACTION[context.action];
  let hold: SpendHold | null = null;
  if (kind) {
    // Transaction.sign dedupes by public key, and so does the fee.
    const signatures = new Set(
      [feePayer.keypair, ...signers].map((k) => k.publicKey.toBase58())
    ).size;
    hold = await reservePlatformSpend(connection, {
      kind,
      lamports:
        txFeeLamports(signatures, computeUnits, microLamports) + rentLamports,
      payers: [feePayer.keypair.publicKey, ...rentPayers],
    });
  }
  const release = async () => {
    if (hold) await releasePlatformSpend(hold);
  };

  // Transaction.sign dedupes by public key, so a fee payer that is also a
  // required signer (the devnet fallback) signs once.
  tx.sign(feePayer.keypair, ...signers);
  if (!tx.signature) throw new Error("transaction failed to sign");
  const signature = bs58.encode(tx.signature);
  try {
    await beforeSend?.({ signature, lastValidBlockHeight });
  } catch (err) {
    await release();
    throw err;
  }

  let sendError: unknown = null;
  try {
    await connection.sendRawTransaction(tx.serialize(), {
      preflightCommitment: "confirmed",
    });
  } catch (err) {
    sendError = err;
  }

  if (sendError instanceof SendTransactionError) {
    await release();
    throw translate(sendError);
  }

  const recorded = recordPlatformTx({
    ...context,
    signature,
    payer: feePayer.keypair.publicKey.toBase58(),
    payerRole: feePayer.role,
    lastValidBlockHeight,
  });

  try {
    if (sendError) throw sendError;
    const { value } = await connection.confirmTransaction(
      { signature, blockhash, lastValidBlockHeight },
      "confirmed"
    );
    if (value.err) {
      throw await failedTransactionError(connection, signature, value.err);
    }
    return signature;
  } catch (err) {
    throw translate(err);
  } finally {
    await recorded;
  }
}

/** A landed-but-failed transaction, with its program logs when available. */
async function failedTransactionError(
  connection: Connection,
  signature: string,
  err: TransactionError
): Promise<Error> {
  const message = `Transaction ${signature} failed: ${JSON.stringify(err)}`;
  try {
    const failed = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    const logs = failed?.meta?.logMessages;
    if (logs) {
      return new SendTransactionError({
        action: "send",
        signature,
        transactionMessage: message,
        logs,
      });
    }
  } catch {
    // Fall through to the bare error.
  }
  return new Error(message);
}
