"use client";

import { useCallback, useState } from "react";
import { useTranslations } from "next-intl";
import { Check, Copy, Question } from "@phosphor-icons/react";
import {
  IDL_PROJECT_ANCHOR_VERSION,
  IDL_PROJECT_CRATE,
  IDL_PROJECT_ZIP_NAME,
} from "@/lib/lab/idl-project";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

export const ANCHOR_INSTALL_GUIDE =
  "https://www.anchor-lang.com/docs/installation";

/**
 * The commands of the Anchor installation guide, with the CLI version of the
 * downloaded project. `anchor idl build` needs Rust and the Anchor CLI only.
 */
export const IDL_BUILD_COMMANDS = {
  rust: "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y",
  avm: "cargo install --git https://github.com/otter-sec/anchor avm --force",
  anchor: `avm install ${IDL_PROJECT_ANCHOR_VERSION}\navm use ${IDL_PROJECT_ANCHOR_VERSION}`,
  build: "anchor idl build -o idl.json",
} as const;

type CommandKey = keyof typeof IDL_BUILD_COMMANDS;

const STEPS: readonly { key: CommandKey; label: string }[] = [
  { key: "rust", label: "stepRust" },
  { key: "avm", label: "stepAvm" },
  { key: "anchor", label: "stepAnchor" },
  { key: "build", label: "stepBuild" },
];

function CommandBlock({ command, step }: { command: string; step: number }) {
  const t = useTranslations("deploy.idl.build");
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard access: the learner selects the text.
    }
  }, [command]);

  return (
    <div className="mt-1 flex items-start gap-2 rounded-md border border-[color:var(--ink-line)] bg-subtle p-2">
      <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre font-mono text-xs leading-5">
        <code>{command}</code>
      </pre>
      <button
        type="button"
        onClick={handleCopy}
        aria-label={t("copy", { step })}
        className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      >
        {copied ? (
          <Check size={16} aria-hidden="true" />
        ) : (
          <Copy size={16} aria-hidden="true" />
        )}
        <span className="sr-only" aria-live="polite">
          {copied ? t("copied") : ""}
        </span>
      </button>
    </div>
  );
}

/**
 * How to build the IDL of the downloaded project: the steps for a local
 * toolchain, each with the command to run.
 */
export function IdlBuildDialog() {
  const t = useTranslations("deploy.idl.build");

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="ghost">
          <Question size={16} aria-hidden="true" />
          {t("open")}
        </Button>
      </DialogTrigger>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-xl grid-cols-[minmax(0,1fr)] overflow-y-auto"
        data-testid="idl-build-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>
            {t("needs", { version: IDL_PROJECT_ANCHOR_VERSION })}
          </DialogDescription>
        </DialogHeader>

        <p
          role="note"
          className="rounded-md border border-yellow-500/40 bg-yellow-500/10 p-3 text-sm"
        >
          {t("runsCode")}
        </p>

        <ol className="list-decimal space-y-3 pl-5 text-sm">
          {STEPS.map((step, index) => (
            <li key={step.key}>
              {t(step.label, {
                version: IDL_PROJECT_ANCHOR_VERSION,
                zip: IDL_PROJECT_ZIP_NAME,
                folder: IDL_PROJECT_CRATE,
              })}
              <CommandBlock
                command={IDL_BUILD_COMMANDS[step.key]}
                step={index + 1}
              />
            </li>
          ))}
          <li>{t("stepAdd", { folder: IDL_PROJECT_CRATE })}</li>
        </ol>

        <p className="text-xs text-muted-foreground">
          {t("firstBuild")} {t("windows")}{" "}
          <a
            href={ANCHOR_INSTALL_GUIDE}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          >
            {t("guide")}
          </a>
        </p>
      </DialogContent>
    </Dialog>
  );
}
