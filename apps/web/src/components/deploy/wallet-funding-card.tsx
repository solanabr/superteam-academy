"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { useTranslations } from "next-intl";
import { ArrowClockwise, Wallet } from "@phosphor-icons/react";
import { useLabConnection } from "@/lib/solana/lab-connection";
import { useLabDevnetGuard } from "@/hooks/use-lab-devnet-guard";
import { useLabKey } from "@/hooks/use-lab-key";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { DeployPausedNotice } from "./deploy-paused-notice";
import { LabKeyNote } from "./lab-key-note";
import { LabNetworkNote } from "./lab-network-note";

const TARGET_SOL = 5;
const FAUCET_URL = "https://faucet.solana.com";
// After the learner comes back to the tab, the card looks for the new balance
// for one minute: 12 reads, 5 s apart. Then it stops, so an open tab costs the
// lab RPC nothing.
const WATCH_INTERVAL_MS = 5_000;
const WATCH_READS = 12;

interface WalletFundingCardProps {
  /**
   * What a pending deploy needs, in lamports. When set, the card measures
   * progress against this figure instead of the standalone 5 SOL target — the
   * deploy panel's inline funding gate passes the estimate it computed.
   */
  requiredLamports?: number;
  /** Every balance read, so a parent gate can re-evaluate without polling. */
  onBalance?: (lamports: number) => void;
}

export function WalletFundingCard({
  requiredLamports,
  onBalance,
}: WalletFundingCardProps = {}) {
  const t = useTranslations("deploy.walletFunding");
  // The learner's lab key: the card funds it, and never reads a wallet.
  const { address } = useLabKey();
  // `refreshBalance` runs from an effect keyed on itself, so the key it closes
  // over has to be referentially stable or the card polls `getBalance` forever.
  // Re-deriving it from the address means a future caller cannot re-break this
  // by handing the card a freshly-parsed `PublicKey` each render.
  const publicKey = useMemo(
    () => (address ? new PublicKey(address) : null),
    [address]
  );
  const { connection } = useLabConnection();
  const { status: labStatus } = useLabDevnetGuard();

  const [balance, setBalance] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const readingRef = useRef(false);

  // With a deploy estimate in hand, "enough" is that estimate — not a flat
  // 5 SOL that is both too much for a small program and no guarantee for a
  // large one.
  const targetSol =
    requiredLamports !== undefined
      ? requiredLamports / LAMPORTS_PER_SOL
      : TARGET_SOL;
  const isReady =
    balance !== null &&
    (requiredLamports !== undefined
      ? balance >= targetSol
      : balance >= TARGET_SOL - 0.5); // ~4.5 SOL is enough
  const isReadyRef = useRef(isReady);
  useEffect(() => {
    isReadyRef.current = isReady;
  }, [isReady]);

  // Reads on mount, on the refresh button, and after a return to the tab.
  // A `background` read keeps the last balance when the RPC does not answer,
  // and does not start while another read is open.
  const refreshBalance = useCallback(
    async (background = false) => {
      if (!publicKey || !connection) return;
      if (background && readingRef.current) return;
      readingRef.current = true;
      setIsLoading(true);
      try {
        const lamports = await connection.getBalance(publicKey, "confirmed");
        setBalance(lamports / LAMPORTS_PER_SOL);
        onBalance?.(lamports);
      } catch {
        if (!background) setBalance(null);
      } finally {
        readingRef.current = false;
        setIsLoading(false);
      }
    },
    [publicKey, connection, onBalance]
  );

  useEffect(() => {
    refreshBalance();
  }, [refreshBalance]);

  // The learner funds the key on the faucet page, in another tab. Back on
  // this tab, the card reads the balance at once and keeps looking until the
  // balance is enough or the minute is over.
  useEffect(() => {
    // A paused lab shows the paused notice, not the card: no reads for it.
    if (!publicKey || !connection || labStatus === "refused") return;
    let timer: ReturnType<typeof setInterval> | undefined;
    let readsLeft = 0;

    const stop = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };
    const read = () => {
      readsLeft -= 1;
      void refreshBalance(true);
    };
    const onReturn = () => {
      stop();
      if (document.visibilityState !== "visible") return;
      readsLeft = WATCH_READS;
      read();
      timer = setInterval(() => {
        if (readsLeft <= 0 || isReadyRef.current) {
          stop();
          return;
        }
        read();
      }, WATCH_INTERVAL_MS);
    };

    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [publicKey, connection, refreshBalance, labStatus]);

  // The faucet control is a link, so the browser opens the page itself. A
  // `window.open` after an awaited copy is blocked by Safari. The copy starts
  // on the same click and does not hold the link.
  const copyAddressForFaucet = () => {
    if (!publicKey) return;
    try {
      navigator.clipboard.writeText(publicKey.toBase58()).then(
        () => setToast(t("faucetToast")),
        () => {}
      );
    } catch {
      // No clipboard API: the faucet page still opens.
    }
  };

  // The lab RPC is not on devnet, or could not say: the lab is paused.
  if (labStatus === "refused") {
    return <DeployPausedNotice variant="funding" reason="unreachable" />;
  }

  // No lab key yet (it is being made, or the learner forgot it): the note
  // says which, and offers a new key.
  if (!publicKey) {
    return (
      <Card className="border-2 border-[color:var(--ink-line)]">
        <CardContent className="py-6">
          <LabKeyNote />
        </CardContent>
      </Card>
    );
  }

  const progressPercent =
    balance !== null ? Math.min((balance / targetSol) * 100, 100) : 0;
  // Nothing is still needed once the card says ready: without an estimate,
  // "ready" starts half a SOL below the suggested balance.
  const shortfall = isReady
    ? 0
    : balance !== null
      ? Math.max(targetSol - balance, 0)
      : targetSol;

  return (
    <Card className="border-2 border-[color:var(--ink-line)]">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-lg">
          <Wallet size={20} weight="duotone" aria-hidden="true" />
          {t("title")}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <LabNetworkNote />
        <LabKeyNote />

        <dl className="grid grid-cols-3 gap-2 text-sm">
          <div>
            <dt className="font-mono text-[10px] uppercase tracking-wide text-text-3">
              {requiredLamports !== undefined ? t("required") : t("suggested")}
            </dt>
            <dd className="font-semibold">{targetSol.toFixed(2)} SOL</dd>
          </div>
          <div>
            <dt className="font-mono text-[10px] uppercase tracking-wide text-text-3">
              {t("balance")}
            </dt>
            <dd className="font-semibold">
              {balance !== null ? `${balance.toFixed(2)} SOL` : "…"}
            </dd>
          </div>
          <div>
            <dt className="font-mono text-[10px] uppercase tracking-wide text-text-3">
              {t("shortfall")}
            </dt>
            <dd className="font-semibold">{shortfall.toFixed(2)} SOL</dd>
          </div>
        </dl>

        <div className="space-y-1">
          <Progress value={progressPercent} className="h-2" />
          {/* "Ready" is a claim about the balance, so it only appears when the
              balance covers the deploy. */}
          {isReady && (
            <p className="text-right text-xs font-semibold text-success">
              {t("readyForDeploy")}
            </p>
          )}
        </div>

        {toast && (
          <p role="status" aria-live="polite" className="text-sm text-success">
            {toast}
          </p>
        )}

        <div className="flex items-center gap-2">
          <Button
            asChild
            className="h-auto min-h-9 flex-1 whitespace-normal text-center"
            variant={isReady ? "outline" : "default"}
          >
            <a
              href={FAUCET_URL}
              target="_blank"
              rel="noopener noreferrer"
              onClick={copyAddressForFaucet}
            >
              {t("openFaucet")}
            </a>
          </Button>
          <Button
            onClick={() => void refreshBalance()}
            disabled={isLoading}
            variant="outline"
            size="icon"
            className="shrink-0"
            aria-label={t("refreshBalance")}
          >
            <ArrowClockwise
              size={16}
              className={isLoading ? "animate-spin" : undefined}
              aria-hidden="true"
            />
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
