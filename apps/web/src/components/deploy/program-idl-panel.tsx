"use client";

import { useCallback, useId, useMemo, useState, type DragEvent } from "react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";
import { DownloadSimple, FileArrowUp } from "@phosphor-icons/react";
import { getCachedBinary } from "@superteam-lms/deploy";
import { readProgramSource } from "@/lib/lab/built-source";
import {
  buildIdlProjectZip,
  IDL_PROJECT_ZIP_NAME,
} from "@/lib/lab/idl-project";
import {
  checkUploadedIdl,
  forgetIdl,
  MAX_IDL_BYTES,
  readStoredIdl,
  storeIdl,
  type IdlRefusal,
} from "@/lib/lab/uploaded-idl";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { IdlBuildDialog } from "./idl-build-dialog";

const GenericProgramExplorer = dynamic(
  () =>
    import("./generic-program-explorer").then((mod) => ({
      default: mod.GenericProgramExplorer,
    })),
  { ssr: false }
);

interface ProgramIdlPanelProps {
  /** The learner's deployed program. The IDL must carry this address. */
  programId: string;
  /** The build the deploy came from, for the `.so` download. */
  buildUuid: string;
  courseSlug: string;
  courseId: string;
}

function saveFile(bytes: Uint8Array, name: string, type: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * Under the deployed-program card: the learner downloads the project, builds
 * its IDL on their own machine, and adds the file here. The IDL then drives
 * the call panel.
 *
 * The IDL is learner-supplied. It stays in this browser, and it is never used
 * for grading or completion.
 */
export function ProgramIdlPanel({
  programId,
  buildUuid,
  courseSlug,
  courseId,
}: ProgramIdlPanelProps) {
  const t = useTranslations("deploy.idl");
  const inputId = useId();
  const [idlJson, setIdlJson] = useState<string | null>(() =>
    readStoredIdl(programId)
  );
  const [refusal, setRefusal] = useState<IdlRefusal | "unreadable" | null>(
    null
  );
  const [dragOver, setDragOver] = useState(false);

  const source = useMemo(() => readProgramSource(programId), [programId]);
  const binary = useMemo(
    () => (buildUuid ? getCachedBinary(buildUuid) : null),
    [buildUuid]
  );

  const addFile = useCallback(
    async (file: File | undefined) => {
      if (!file) return;
      // Refused by size before the file is read.
      if (file.size > MAX_IDL_BYTES) {
        setRefusal("tooLarge");
        return;
      }
      let text: string;
      try {
        text = await file.text();
      } catch {
        setRefusal("unreadable");
        return;
      }
      const check = checkUploadedIdl(text, programId);
      if (!check.ok) {
        setRefusal(check.reason);
        return;
      }
      storeIdl(programId, check.idlJson);
      setRefusal(null);
      setIdlJson(check.idlJson);
    },
    [programId]
  );

  const handleDrop = (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setDragOver(false);
    void addFile(event.dataTransfer.files[0]);
  };

  if (idlJson) {
    return (
      <div className="space-y-3" data-testid="program-idl-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">{t("added")}</p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              forgetIdl(programId);
              setIdlJson(null);
            }}
          >
            {t("remove")}
          </Button>
        </div>
        <GenericProgramExplorer
          idlJson={idlJson}
          courseSlug={courseSlug}
          courseId={courseId}
        />
      </div>
    );
  }

  return (
    <Card
      className="border-2 border-[color:var(--ink-line)]"
      data-testid="program-idl-panel"
    >
      <CardHeader className="pb-3">
        <CardTitle className="text-lg">{t("title")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">{t("intro")}</p>

        <ol className="list-decimal space-y-1 pl-5 text-sm">
          <li>{t("stepDownload")}</li>
          <li>{t("stepBuild")}</li>
          <li>{t("stepAdd")}</li>
        </ol>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            disabled={!source}
            onClick={() => {
              if (!source) return;
              saveFile(
                buildIdlProjectZip(source, programId),
                IDL_PROJECT_ZIP_NAME,
                "application/zip"
              );
            }}
          >
            <DownloadSimple size={16} aria-hidden="true" />
            {t("downloadProject")}
          </Button>
          {binary && (
            <Button
              variant="outline"
              onClick={() =>
                saveFile(
                  binary,
                  "academy_program.so",
                  "application/octet-stream"
                )
              }
            >
              <DownloadSimple size={16} aria-hidden="true" />
              {t("downloadBinary")}
            </Button>
          )}
          <IdlBuildDialog />
        </div>
        {!source && (
          <p className="text-xs text-muted-foreground">{t("noSource")}</p>
        )}

        <label
          htmlFor={inputId}
          onDragOver={(event) => {
            event.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={handleDrop}
          className={cn(
            "flex cursor-pointer flex-col items-center gap-1 rounded-md border-2 border-dashed border-[color:var(--ink-line)] px-4 py-6 text-center text-sm transition-colors focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-primary",
            dragOver && "bg-[var(--success-bg)]"
          )}
        >
          <FileArrowUp size={24} aria-hidden="true" />
          <span className="font-medium">{t("drop")}</span>
          <span className="text-xs text-muted-foreground">{t("dropHint")}</span>
          <input
            id={inputId}
            type="file"
            accept=".json,application/json"
            className="sr-only"
            onChange={(event) => {
              void addFile(event.target.files?.[0]);
              // The same file can be chosen again after a fix.
              event.target.value = "";
            }}
          />
        </label>

        {refusal && (
          <p
            role="alert"
            className="rounded-md border border-yellow-500/40 bg-yellow-500/10 p-3 text-sm"
          >
            {t(`refused.${refusal}`)}
          </p>
        )}

        <p className="text-xs text-muted-foreground">{t("privacy")}</p>
      </CardContent>
    </Card>
  );
}
