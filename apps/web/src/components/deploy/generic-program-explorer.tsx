"use client";

import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import type { WalletName } from "@solana/wallet-adapter-base";
import {
  Transaction,
  TransactionInstruction,
  PublicKey,
} from "@solana/web3.js";
import { BorshInstructionCoder, BorshCoder, BN } from "@coral-xyz/anchor";
import type { Idl } from "@coral-xyz/anchor";
import { useTranslations } from "next-intl";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { labExplorerUrl } from "@/lib/solana/lab";
import { useLabConnection } from "@/lib/solana/lab-connection";
import { useLabDevnetGuard } from "@/hooks/use-lab-devnet-guard";
import { useLabKey } from "@/hooks/use-lab-key";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { isUserRejection } from "@/lib/solana/wallet-errors";
import {
  extractCustomErrorCode,
  resolveIdlError,
  type ProgramError,
} from "@/lib/solana/parse-program-error";
import {
  resolveAllAccounts,
  type IdlAccountDef,
} from "@/lib/solana/account-resolver";
import { DeployPausedNotice } from "./deploy-paused-notice";
import { LabKeyNote } from "./lab-key-note";
import { LabNetworkNote } from "./lab-network-note";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface GenericProgramExplorerProps {
  /** Raw IDL JSON string, from the content bundle or from the build server */
  idlJson: string;
  courseSlug: string;
  courseId: string;
  /**
   * The program to call, when the IDL is that program's own. Without it, the
   * panel calls the learner's latest deploy in the course.
   */
  programId?: string;
}

interface TxHistoryEntry {
  instruction: string;
  signature: string;
  logs: string[];
  success: boolean;
  timestamp: number;
}

interface ArgValue {
  name: string;
  type: string;
  value: string;
}

/** What the panel shows after a call: the decoded account, or that there is none. */
type AccountView =
  | { kind: "decoded"; typeName: string; fields: Record<string, unknown> }
  | { kind: "empty" };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function truncateAddress(addr: string): string {
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

/**
 * Convert an IDL name to Title Case: "initializeCounter" and
 * "initialize_counter" → "Initialize Counter"
 */
function formatInstructionName(name: string): string {
  return name
    .replace(/([A-Z])/g, " $1")
    .split(/[\s_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * Convert a string arg value to the appropriate type for BorshInstructionCoder.
 * Handles u64/i64/u128/i128 as BN, smaller ints as number, booleans, PublicKeys.
 */
function coerceArgValue(
  value: string,
  idlType: string
): number | BN | boolean | PublicKey | string {
  switch (idlType) {
    case "u8":
    case "u16":
    case "u32":
    case "i8":
    case "i16":
    case "i32":
      return Number(value);
    case "u64":
    case "i64":
    case "u128":
    case "i128":
      return new BN(value);
    case "bool":
      return value === "true";
    case "pubkey":
    case "publicKey":
      return new PublicKey(value);
    default:
      return value;
  }
}

/** Current IDLs name the address type `pubkey`. Older ones name it `publicKey`. */
function isPubkeyType(t: string): boolean {
  return t === "pubkey" || t === "publicKey";
}

/** Check if an IDL arg type is numeric */
function isNumericType(t: string): boolean {
  return /^[ui](8|16|32|64|128)$/.test(t);
}

/**
 * The panel has one text field for each argument, so it takes only the types
 * one line of text can hold. It would send any other type as wrong bytes.
 */
function isEnterableType(type: unknown): boolean {
  return (
    typeof type === "string" &&
    (isNumericType(type) ||
      isPubkeyType(type) ||
      type === "bool" ||
      type === "string")
  );
}

/** Check if an IDL arg type needs BN (> 32 bits) */
function isBigNumType(t: string): boolean {
  return /^[ui](64|128)$/.test(t);
}

/**
 * Name the IDL account type whose discriminator starts the account data.
 * Returns null when no type matches.
 */
function matchAccountType(idl: Idl, data: Buffer): string | null {
  const accounts =
    (idl as { accounts?: { name: string; discriminator?: number[] }[] })
      .accounts ?? [];
  for (const acc of accounts) {
    const disc = acc.discriminator;
    if (!Array.isArray(disc) || disc.length === 0) continue;
    if (data.length < disc.length) continue;
    if (disc.every((byte, i) => data[i] === byte)) return acc.name;
  }
  return null;
}

/** Turn decoded fields into values the panel can print. */
function toDisplayFields(
  decoded: Record<string, unknown>
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(decoded)) {
    if (val instanceof BN) {
      fields[key] = val.toString();
    } else if (val instanceof PublicKey) {
      fields[key] = val.toBase58();
    } else {
      fields[key] = val;
    }
  }
  return fields;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function GenericProgramExplorer({
  idlJson,
  courseSlug,
  courseId,
  programId: ownProgramId,
}: GenericProgramExplorerProps) {
  const t = useTranslations("deploy.explorer");
  // The lab key signs and pays: the learner's own wallet signs nothing in
  // the lab. `useWallet` is still read by the extension reconnect path below.
  const { signer } = useLabKey();
  const publicKey = signer?.publicKey ?? null;
  const signTransaction = signer?.signTransaction ?? null;
  const { disconnect, wallet, select } = useWallet();
  // The lab connection, never the app's: every transaction here is a lab one.
  const { connection } = useLabConnection();
  const { status: labStatus, ensureDevnet } = useLabDevnetGuard();
  const { setVisible: openWalletModal } = useWalletModal();
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [pendingReconnectWallet, setPendingReconnectWallet] =
    useState<WalletName | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const executingRef = useRef(false);

  // Parse IDL
  const idl = useMemo<Idl | null>(() => {
    try {
      const parsed = JSON.parse(idlJson);
      if (!Array.isArray(parsed.instructions) || !parsed.metadata?.name) {
        return null;
      }
      return parsed as Idl;
    } catch {
      return null;
    }
  }, [idlJson]);

  const programName = useMemo(
    () =>
      (idl as { metadata?: { name?: string } } | null)?.metadata?.name ?? "",
    [idl]
  );

  // Wallet-scoped localStorage key prefix to prevent cross-user cache leaks
  const walletPrefix = publicKey ? publicKey.toBase58().slice(0, 8) : "";
  // An account key belongs to the program that made the account, so a new
  // program does not get the keys of the one before it.
  const storagePrefix = [walletPrefix, programName, courseSlug, ownProgramId]
    .filter(Boolean)
    .join("-");

  // Instruction coder (singleton per IDL)
  const instructionCoder = useMemo(() => {
    if (!idl) return null;
    try {
      return new BorshInstructionCoder(
        idl as unknown as ConstructorParameters<typeof BorshInstructionCoder>[0]
      );
    } catch {
      return null;
    }
  }, [idl]);

  // Account coder for deserialization
  const accountCoder = useMemo(() => {
    if (!idl) return null;
    try {
      return new BorshCoder(
        idl as unknown as ConstructorParameters<typeof BorshCoder>[0]
      );
    } catch {
      return null;
    }
  }, [idl]);

  // State
  const [programId, setProgramId] = useState<string | null>(
    ownProgramId ?? null
  );
  const [txHistory, setTxHistory] = useState<TxHistoryEntry[]>([]);
  const [isExecuting, setIsExecuting] = useState(false);
  const [activeInstruction, setActiveInstruction] = useState<string | null>(
    null
  );
  const [argValues, setArgValues] = useState<Record<string, ArgValue[]>>({});
  const [manualAccounts, setManualAccounts] = useState<
    Record<string, Record<string, string>>
  >({});
  const [programError, setProgramError] = useState<ProgramError | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [walletError, setWalletError] = useState(false);
  // Account data display. Null until the first confirmed call.
  const [accountView, setAccountView] = useState<AccountView | null>(null);
  const [accountDataLoading, setAccountDataLoading] = useState(false);
  const [lastFetchedAt, setLastFetchedAt] = useState(0);
  const [expandedTx, setExpandedTx] = useState<string | null>(null);

  const txEndRef = useRef<HTMLDivElement>(null);

  // Clear stale errors when wallet reconnects (covers external reconnection
  // through browser extension, not just our handleReconnectWallet button)
  useEffect(() => {
    if (publicKey) {
      setWalletError(false);
      setErrorMessage(null);
      setProgramError(null);
      reconnectAttemptsRef.current = 0;
    }
  }, [publicKey]);

  // State-driven reconnection: after select(null) deselects the adapter,
  // re-select the remembered wallet once the provider reflects the change.
  useEffect(() => {
    if (pendingReconnectWallet && !wallet) {
      select(pendingReconnectWallet);
      setPendingReconnectWallet(null);
      setIsReconnecting(false);
    }
  }, [pendingReconnectWallet, wallet, select]);

  // Safety timeout: if reconnection doesn't complete within 5s, give up
  // and let the user trigger it manually.
  useEffect(() => {
    if (!pendingReconnectWallet) return;
    const timeout = setTimeout(() => {
      setPendingReconnectWallet(null);
      setIsReconnecting(false);
      setWalletError(true);
    }, 5000);
    return () => clearTimeout(timeout);
  }, [pendingReconnectWallet]);

  // ---------------------------------------------------------------------------
  // Load program ID
  // ---------------------------------------------------------------------------

  useEffect(() => {
    if (ownProgramId) {
      setProgramId(ownProgramId);
      return;
    }
    // Read from wallet-scoped localStorage key
    if (walletPrefix) {
      try {
        const stored = localStorage.getItem(
          `program-${walletPrefix}-${courseSlug}`
        );
        if (stored) setProgramId(stored);
      } catch {
        // non-critical
      }
    }

    async function checkServer() {
      try {
        const res = await fetch(
          `/api/deploy/save?courseId=${encodeURIComponent(courseId)}`
        );
        if (!res.ok) return;
        const data = await res.json();
        if (data.deployed && data.programId) {
          setProgramId(data.programId);
          if (walletPrefix) {
            try {
              localStorage.setItem(
                `program-${walletPrefix}-${courseSlug}`,
                data.programId
              );
            } catch {
              // non-critical
            }
          }
        }
      } catch {
        // non-critical
      }
    }
    checkServer();
  }, [courseSlug, courseId, walletPrefix, ownProgramId]);

  // Auto-scroll tx history
  useEffect(() => {
    txEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [txHistory]);

  // ---------------------------------------------------------------------------
  // Fetch account data (generic — uses BorshCoder)
  // ---------------------------------------------------------------------------

  const fetchAccountData = useCallback(
    async (accountPubkey: PublicKey) => {
      if (!idl || !accountCoder) {
        setAccountView({ kind: "empty" });
        return;
      }

      setAccountDataLoading(true);
      try {
        const info = await connection.getAccountInfo(accountPubkey);
        setLastFetchedAt(Date.now());
        if (!info) {
          setAccountView({ kind: "empty" });
          return;
        }

        // The first bytes of the data say which account type it holds.
        const data = Buffer.from(info.data);
        const typeName = matchAccountType(idl, data);
        if (!typeName) {
          setAccountView({ kind: "empty" });
          return;
        }
        const decoded = accountCoder.accounts.decodeUnchecked(
          typeName,
          data
        ) as Record<string, unknown>;
        setAccountView({
          kind: "decoded",
          typeName,
          fields: toDisplayFields(decoded),
        });
      } catch {
        // The read or the decode failed: there is no data to show.
        setAccountView({ kind: "empty" });
      } finally {
        setAccountDataLoading(false);
      }
    },
    [connection, idl, accountCoder]
  );

  // ---------------------------------------------------------------------------
  // Wallet reconnect handler
  // ---------------------------------------------------------------------------

  // Fully reset the adapter to clear Phantom's stale keyring session.
  // select(null) drops the stale adapter; the state-driven useEffect
  // on pendingReconnectWallet re-selects it once the provider reflects
  // the deselection, triggering a fresh autoConnect with a new keyring.
  const handleReconnectWallet = useCallback(async () => {
    if (isReconnecting) return;
    setIsReconnecting(true);

    const walletName = wallet?.adapter.name ?? null;

    // Clear transaction-related errors; walletError is managed by
    // reconnection outcome (publicKey useEffect clears it on success).
    setErrorMessage(null);
    setProgramError(null);

    try {
      await disconnect();
    } catch {
      // ignore — adapter may already be disconnected
    }

    // Fully deselect the adapter so the provider drops the stale instance.
    select(null);

    if (walletName) {
      setPendingReconnectWallet(walletName);
    } else {
      // No wallet was previously selected — fall back to the modal
      setIsReconnecting(false);
      openWalletModal(true);
    }
  }, [disconnect, wallet, select, openWalletModal, isReconnecting]);

  // ---------------------------------------------------------------------------
  // Execute instruction
  // ---------------------------------------------------------------------------

  const executeInstruction = useCallback(
    async (ixName: string) => {
      if (
        !publicKey ||
        !signTransaction ||
        !programId ||
        !idl ||
        !instructionCoder
      )
        return;

      if (executingRef.current) return;
      executingRef.current = true;

      setIsExecuting(true);
      setErrorMessage(null);
      setProgramError(null);

      try {
        // Nothing is signed or sent until the lab RPC is known to be on
        // devnet. A refusal swaps the widget for the paused notice.
        if (!(await ensureDevnet())) return;

        // Find the instruction definition in the IDL
        const ixDef = (
          idl as {
            instructions: {
              name: string;
              accounts: IdlAccountDef[];
              args: { name: string; type: string }[];
            }[];
          }
        ).instructions.find((ix) => ix.name === ixName);
        if (!ixDef) throw new Error(t("unknownInstruction", { name: ixName }));

        // Build args object
        const args: Record<string, unknown> = {};
        const currentArgs = argValues[ixName] ?? [];
        for (const argDef of ixDef.args) {
          const argVal = currentArgs.find((a) => a.name === argDef.name);
          const rawType =
            typeof argDef.type === "string" ? argDef.type : "string";
          args[argDef.name] = argVal
            ? coerceArgValue(argVal.value, rawType)
            : rawType === "bool"
              ? false
              : isNumericType(rawType)
                ? isBigNumType(rawType)
                  ? new BN(0)
                  : 0
                : "";
        }

        // Encode instruction data
        const data = instructionCoder.encode(ixName, args);

        // Resolve accounts (pass programId for PDA derivation)
        const resolutions = resolveAllAccounts(
          ixDef.accounts,
          publicKey,
          storagePrefix,
          programId
        );

        // Check for manual overrides
        const manual = manualAccounts[ixName] ?? {};
        const keys: {
          pubkey: PublicKey;
          isSigner: boolean;
          isWritable: boolean;
        }[] = [];
        const extraSigners: import("@solana/web3.js").Keypair[] = [];

        for (let i = 0; i < resolutions.length; i++) {
          const r = resolutions[i]!;
          const accDef = ixDef.accounts[i]!;
          const accName = accDef.name;

          if (r.resolved) {
            const acct = r.account;
            // Check for manual override
            if (manual[accName]) {
              keys.push({
                pubkey: new PublicKey(manual[accName]),
                isSigner: acct.isSigner,
                isWritable: acct.isWritable,
              });
            } else {
              keys.push({
                pubkey: acct.pubkey,
                isSigner: acct.isSigner,
                isWritable: acct.isWritable,
              });
              if (acct.keypair) {
                extraSigners.push(acct.keypair);
              }
            }
          } else {
            const unresolved = r.unresolved;
            // Must have manual entry
            if (!manual[accName]) {
              throw new Error(t("accountNotResolved", { name: accName }));
            }
            keys.push({
              pubkey: new PublicKey(manual[accName]),
              isSigner: unresolved.isSigner,
              isWritable: unresolved.isWritable,
            });
          }
        }

        // Build and send transaction
        const ix = new TransactionInstruction({
          keys,
          programId: new PublicKey(programId),
          data,
        });

        const tx = new Transaction().add(ix);
        tx.feePayer = publicKey;
        const latestBlockhash = await connection.getLatestBlockhash();
        tx.recentBlockhash = latestBlockhash.blockhash;

        if (extraSigners.length > 0) {
          tx.partialSign(...extraSigners);
        }

        const signed = await signTransaction(tx);
        const signature = await connection.sendRawTransaction(
          signed.serialize()
        );

        await connection.confirmTransaction(
          { signature, ...latestBlockhash },
          "confirmed"
        );

        // Fetch logs
        let logs: string[] = [];
        let success = true;
        try {
          const txResult = await connection.getTransaction(signature, {
            commitment: "confirmed",
            maxSupportedTransactionVersion: 0,
          });
          if (txResult?.meta?.logMessages) logs = txResult.meta.logMessages;
          if (txResult?.meta?.err) success = false;
        } catch {
          // non-critical
        }

        setTxHistory((prev) => [
          ...prev,
          {
            instruction: ixName,
            signature,
            logs,
            success,
            timestamp: Date.now(),
          },
        ]);

        // Read the first writable non-signer account the call used, 1.5s
        // after it confirms. An address the learner entered counts.
        const mutAccount = keys.find((k) => k.isWritable && !k.isSigner);
        if (mutAccount) {
          const pubkey = mutAccount.pubkey;
          setTimeout(() => {
            fetchAccountData(pubkey);
          }, 1500);
        } else {
          // The call wrote to no account. Data from an earlier call stays.
          setAccountView((prev) => prev ?? { kind: "empty" });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);

        // User pressed "Reject" in wallet popup — not an error, just a cancel
        if (isUserRejection(msg)) {
          return;
        }

        // Try to extract custom error from message
        const code = extractCustomErrorCode(
          msg.includes("custom program error") ? [msg] : []
        );
        if (code !== null && idl) {
          const resolved = resolveIdlError(code, idl);
          if (resolved) {
            setProgramError(resolved);
            setTxHistory((prev) => [
              ...prev,
              {
                instruction: ixName,
                signature: "failed",
                logs: [msg],
                success: false,
                timestamp: Date.now(),
              },
            ]);
            return;
          }
        }

        setErrorMessage(msg);
      } finally {
        executingRef.current = false;
        setIsExecuting(false);
      }
    },
    [
      publicKey,
      signTransaction,
      programId,
      idl,
      instructionCoder,
      argValues,
      manualAccounts,
      connection,
      ensureDevnet,
      storagePrefix,
      fetchAccountData,
    ]
  );

  // ---------------------------------------------------------------------------
  // Render: Error states
  // ---------------------------------------------------------------------------

  // The lab RPC is not on devnet, or could not say: the lab is paused.
  if (labStatus === "refused") {
    return <DeployPausedNotice variant="explorer" reason="unreachable" />;
  }

  if (!idl || !instructionCoder) {
    return (
      <Card className="border-red-500/30 bg-red-500/5">
        <CardContent className="py-8 text-center">
          <p className="text-sm text-red-400">
            {t("invalidIdl") || "Invalid or missing program IDL."}
          </p>
        </CardContent>
      </Card>
    );
  }

  if (!programId) {
    return (
      <Card className="border-yellow-500/30 bg-yellow-500/5">
        <CardContent className="py-8 text-center">
          <p className="text-sm text-muted-foreground">{t("deployFirst")}</p>
        </CardContent>
      </Card>
    );
  }

  if (walletError) {
    return (
      <Card className="border-yellow-500/30 bg-yellow-500/5">
        <CardContent className="space-y-4 py-8 text-center">
          <p className="text-sm text-muted-foreground">
            {t("walletSessionExpired")}
          </p>
          <div className="flex items-center justify-center gap-2">
            <Button
              onClick={handleReconnectWallet}
              size="sm"
              disabled={isReconnecting}
            >
              {isReconnecting ? t("executing") + "..." : t("reconnectWallet")}
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  // No lab key yet (it is being made, or the learner forgot it): the note
  // says which, and offers a new key.
  if (!publicKey) return <LabKeyNote />;

  // ---------------------------------------------------------------------------
  // Render: Main UI
  // ---------------------------------------------------------------------------

  const instructions = (
    idl as {
      instructions: {
        name: string;
        accounts: IdlAccountDef[];
        args: { name: string; type: string }[];
      }[];
    }
  ).instructions;

  return (
    <Card className="border-border/50">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-lg">
          <svg
            className="h-5 w-5"
            fill="none"
            viewBox="0 0 24 24"
            strokeWidth={1.5}
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="m6.75 7.5 3 2.25-3 2.25m4.5 0h3m-9 8.25h13.5A2.25 2.25 0 0 0 21 18V6a2.25 2.25 0 0 0-2.25-2.25H5.25A2.25 2.25 0 0 0 3 6v12a2.25 2.25 0 0 0 2.25 2.25z"
            />
          </svg>
          {t("title")} — {formatInstructionName(programName)}
        </CardTitle>
        <p className="font-mono text-xs text-muted-foreground">
          {truncateAddress(programId)}
        </p>
        <LabNetworkNote />
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Instruction cards */}
        {instructions.map((ix) => {
          const isActive = activeInstruction === ix.name;
          // The panel has no fields for a group of accounts either.
          const canCall =
            ix.args.every((arg) => isEnterableType(arg.type)) &&
            !ix.accounts.some((acc) => "accounts" in acc);
          const currentArgs = argValues[ix.name] ?? [];
          const resolutions = publicKey
            ? resolveAllAccounts(
                ix.accounts,
                publicKey,
                storagePrefix,
                programId ?? undefined
              )
            : [];
          const hasUnresolved = resolutions.some((r) => {
            if (!r.resolved) {
              const manual = manualAccounts[ix.name];
              return !manual?.[r.unresolved.name];
            }
            return false;
          });

          return (
            <div
              key={ix.name}
              className="border-border/50 bg-muted/10 rounded-lg border"
            >
              {/* Instruction header — clickable */}
              <button
                type="button"
                onClick={() => setActiveInstruction(isActive ? null : ix.name)}
                className="flex w-full items-center justify-between px-4 py-3 text-left"
              >
                <span className="text-sm font-semibold">
                  {formatInstructionName(ix.name)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {ix.args.length > 0
                    ? `${ix.args.length} arg${ix.args.length > 1 ? "s" : ""}`
                    : t("noArgs") || "no args"}
                  {" · "}
                  {ix.accounts.length} account
                  {ix.accounts.length > 1 ? "s" : ""}
                </span>
              </button>

              {/* Expanded content */}
              {isActive && !canCall && (
                <p className="border-border/30 border-t px-4 py-3 text-xs text-muted-foreground">
                  {t("cannotCall")}
                </p>
              )}
              {isActive && canCall && (
                <div className="border-border/30 space-y-3 border-t px-4 py-3">
                  {/* Arg inputs */}
                  {ix.args.length > 0 && (
                    <div className="space-y-2">
                      <h4 className="text-xs font-semibold uppercase text-muted-foreground">
                        {t("arguments") || "Arguments"}
                      </h4>
                      {ix.args.map((arg) => {
                        const rawType =
                          typeof arg.type === "string" ? arg.type : "string";
                        const currentVal =
                          currentArgs.find((a) => a.name === arg.name)?.value ??
                          "";

                        return (
                          <div
                            key={arg.name}
                            className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2"
                          >
                            <label className="shrink-0 text-xs text-muted-foreground sm:w-24">
                              {arg.name}
                              <span className="text-muted-foreground/60 ml-1 text-[10px]">
                                ({rawType})
                              </span>
                            </label>
                            {rawType === "bool" ? (
                              <button
                                type="button"
                                onClick={() => {
                                  const newVal =
                                    currentVal === "true" ? "false" : "true";
                                  setArgValues((prev) => ({
                                    ...prev,
                                    [ix.name]: [
                                      ...(prev[ix.name] ?? []).filter(
                                        (a) => a.name !== arg.name
                                      ),
                                      {
                                        name: arg.name,
                                        type: rawType,
                                        value: newVal,
                                      },
                                    ],
                                  }));
                                }}
                                className={cn(
                                  "rounded-md px-3 py-1 text-xs font-medium",
                                  currentVal === "true"
                                    ? "bg-[var(--success-light)] text-success"
                                    : "bg-muted text-muted-foreground"
                                )}
                              >
                                {currentVal === "true" ? "true" : "false"}
                              </button>
                            ) : (
                              <input
                                type="text"
                                value={currentVal}
                                onChange={(e) => {
                                  setArgValues((prev) => ({
                                    ...prev,
                                    [ix.name]: [
                                      ...(prev[ix.name] ?? []).filter(
                                        (a) => a.name !== arg.name
                                      ),
                                      {
                                        name: arg.name,
                                        type: rawType,
                                        value: e.target.value,
                                      },
                                    ],
                                  }));
                                }}
                                placeholder={
                                  isPubkeyType(rawType)
                                    ? t("base58AddressPlaceholder")
                                    : isBigNumType(rawType)
                                      ? "0 (string-backed BN)"
                                      : rawType
                                }
                                className="flex-1 rounded-md border border-border bg-background px-2 py-1 font-mono text-xs"
                              />
                            )}
                            {isPubkeyType(rawType) && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-6 px-2 text-[10px]"
                                onClick={() => {
                                  setArgValues((prev) => ({
                                    ...prev,
                                    [ix.name]: [
                                      ...(prev[ix.name] ?? []).filter(
                                        (a) => a.name !== arg.name
                                      ),
                                      {
                                        name: arg.name,
                                        type: rawType,
                                        value: publicKey.toBase58(),
                                      },
                                    ],
                                  }));
                                }}
                              >
                                {t("myWallet")}
                              </Button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Account chips */}
                  <div className="space-y-1.5">
                    <h4 className="text-xs font-semibold uppercase text-muted-foreground">
                      {t("accounts") || "Accounts"}
                    </h4>
                    <div className="flex flex-wrap gap-1.5">
                      {resolutions.map((r, i) => {
                        const accName = ix.accounts[i]!.name;
                        if (r.resolved) {
                          return (
                            <span
                              key={accName}
                              className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground"
                              title={r.account.pubkey.toBase58()}
                            >
                              {r.account.label}
                            </span>
                          );
                        }
                        // Unresolved — editable input
                        return (
                          <div
                            key={accName}
                            className="flex items-center gap-1"
                          >
                            <span className="text-[10px] text-orange-400">
                              {accName}:
                            </span>
                            <input
                              type="text"
                              value={manualAccounts[ix.name]?.[accName] ?? ""}
                              onChange={(e) => {
                                setManualAccounts((prev) => ({
                                  ...prev,
                                  [ix.name]: {
                                    ...(prev[ix.name] ?? {}),
                                    [accName]: e.target.value,
                                  },
                                }));
                              }}
                              placeholder={t("publicKeyPlaceholder")}
                              className="w-full rounded border border-orange-500/30 bg-background px-1 py-0.5 font-mono text-[10px] sm:w-32"
                            />
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Execute button */}
                  <Button
                    onClick={() => executeInstruction(ix.name)}
                    disabled={isExecuting || hasUnresolved}
                    size="sm"
                    className="w-full bg-gradient-to-r from-solana-purple to-solana-green font-semibold text-white hover:opacity-90"
                  >
                    {isExecuting
                      ? t("executing") + "..."
                      : t("executeInstruction", {
                          name: formatInstructionName(ix.name),
                        })}
                  </Button>
                </div>
              )}
            </div>
          );
        })}

        {/* Spinner */}
        {isExecuting && (
          <div className="flex items-center justify-center gap-2 py-2">
            <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
            <span className="text-sm text-muted-foreground">
              {t("executing")}...
            </span>
          </div>
        )}

        {/* Program error callout */}
        {programError && (
          <div className="rounded-lg border-2 border-orange-500/40 bg-orange-500/10 px-4 py-3">
            <p className="text-sm font-semibold text-orange-400">
              {programError.name} ({programError.code}): {programError.msg}
            </p>
          </div>
        )}

        {/* Generic error */}
        {errorMessage && !programError && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3">
            <p className="text-sm text-red-400">{errorMessage}</p>
          </div>
        )}

        {/* Account data display */}
        {accountView && (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">
                {t("accountData") || "Account Data"}
              </h3>
              {accountView.kind === "decoded" && lastFetchedAt > 0 && (
                <span className="text-[10px] text-muted-foreground">
                  {t("lastFetched", {
                    seconds: String(
                      Math.floor((Date.now() - lastFetchedAt) / 1000)
                    ),
                  })}
                </span>
              )}
            </div>
            {accountDataLoading ? (
              <div className="bg-muted/30 h-16 animate-pulse rounded-lg" />
            ) : accountView.kind === "decoded" ? (
              <div className="bg-muted/30 rounded-lg p-3 text-xs">
                <h4 className="mb-2 font-semibold text-foreground">
                  {accountView.typeName}
                </h4>
                <div className="space-y-1">
                  {Object.entries(accountView.fields).map(([field, value]) => (
                    <div
                      key={field}
                      className="flex items-center justify-between"
                    >
                      <span className="text-muted-foreground">{field}</span>
                      <span className="font-mono">
                        {typeof value === "string" && value.length > 20
                          ? truncateAddress(value)
                          : String(value)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {t("noAccountData")}
              </p>
            )}
          </div>
        )}

        {/* Transaction history */}
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">{t("txHistory")}</h3>
          {txHistory.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t("noTxYet") || "No transactions yet."}
            </p>
          ) : (
            <div className="max-h-48 space-y-1.5 overflow-y-auto">
              {txHistory.slice(-5).map((entry, idx) => (
                <div
                  key={`${entry.signature}-${idx}`}
                  className="bg-muted/30 rounded-md px-3 py-2"
                >
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                      {formatInstructionName(entry.instruction)}
                    </span>
                    {entry.signature !== "failed" ? (
                      <a
                        href={labExplorerUrl("tx", entry.signature)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="shrink-0 font-mono text-primary hover:underline"
                      >
                        {entry.signature.slice(0, 8)}...
                      </a>
                    ) : (
                      <span className="font-mono text-red-400">
                        {t("failed")}
                      </span>
                    )}
                    <span
                      className={cn(
                        "text-[10px] font-medium",
                        entry.success ? "text-success" : "text-red-500"
                      )}
                    >
                      {entry.success ? t("confirmed") : t("failed")}
                    </span>
                    {entry.logs.length > 0 && (
                      <button
                        onClick={() =>
                          setExpandedTx(
                            expandedTx === `${entry.signature}-${idx}`
                              ? null
                              : `${entry.signature}-${idx}`
                          )
                        }
                        className="ml-auto text-[10px] text-muted-foreground hover:text-foreground"
                      >
                        {t("programLogs")}{" "}
                        {expandedTx === `${entry.signature}-${idx}`
                          ? "[-]"
                          : "[+]"}
                      </button>
                    )}
                  </div>
                  {expandedTx === `${entry.signature}-${idx}` && (
                    <div className="mt-2 max-h-32 overflow-y-auto rounded bg-zinc-900 p-2 font-mono text-[10px] text-zinc-400">
                      {entry.logs.map((log, logIdx) => (
                        <div key={logIdx} className="break-all">
                          {log}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              <div ref={txEndRef} />
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
