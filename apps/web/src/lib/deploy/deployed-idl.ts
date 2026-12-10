import type { DeployStateScope } from "./deploy-state-storage";
import { readProgramIdl, type ProgramIdl } from "./program-idl";

/**
 * `localStorage` for the IDL of the program a learner deployed in a lesson, so
 * the call panel is still there after a reload. One entry for each lab key and
 * lesson: the next deploy replaces it.
 */

const PREFIX = "deploy-idl-";

function storageKey(scope: DeployStateScope): string | null {
  if (!scope.keyPrefix) return null;
  return `${PREFIX}${scope.keyPrefix}-${scope.courseId}-${scope.lessonId}`;
}

/** Keeps the IDL of the deploy that just ended, or drops the one before it. */
export function writeDeployedIdl(
  scope: DeployStateScope,
  idl: ProgramIdl | null
): void {
  const key = storageKey(scope);
  if (!key) return;
  try {
    if (idl) localStorage.setItem(key, JSON.stringify(idl));
    else localStorage.removeItem(key);
  } catch {
    // Storage is full or blocked: the lesson shows no call panel.
  }
}

/** The IDL of `programId`, or null. An IDL of another program is never given. */
export function readDeployedIdl(
  scope: DeployStateScope,
  programId: string
): ProgramIdl | null {
  const key = storageKey(scope);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    const idl = raw ? readProgramIdl(JSON.parse(raw) as unknown) : null;
    return idl?.address === programId ? idl : null;
  } catch {
    return null;
  }
}
