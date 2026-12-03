/**
 * The learner's program source as it was built, kept so the learner can
 * download the project of a deployed program.
 *
 * A build puts its source in memory under the program id it was built with.
 * A recorded deploy moves that one source to browser storage, so it is still
 * there after a reload. Nothing here is sent to a server.
 */

const STORAGE_PREFIX = "lab-source:";
const INDEX_KEY = "lab-source-index";
/** Stored sources kept in one browser. The oldest go first. */
const MAX_STORED = 10;

const built = new Map<string, string>();

/** Called by the build: `source` already carries `programId` in `declare_id!`. */
export function rememberBuiltSource(programId: string, source: string): void {
  built.set(programId, source);
}

function readIndex(): string[] {
  try {
    const raw = localStorage.getItem(INDEX_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

/** Called when a deploy succeeds: keep the source of the deployed program. */
export function keepDeployedSource(programId: string): void {
  const source = built.get(programId);
  if (source === undefined) return;
  try {
    localStorage.setItem(STORAGE_PREFIX + programId, source);
    const index = [programId, ...readIndex().filter((id) => id !== programId)];
    for (const old of index.slice(MAX_STORED)) {
      localStorage.removeItem(STORAGE_PREFIX + old);
    }
    localStorage.setItem(INDEX_KEY, JSON.stringify(index.slice(0, MAX_STORED)));
  } catch {
    // Storage is full or blocked: the download is not offered after a reload.
  }
}

/** The source of a program built or deployed from this browser, if known. */
export function readProgramSource(programId: string): string | null {
  const inMemory = built.get(programId);
  if (inMemory !== undefined) return inMemory;
  try {
    return localStorage.getItem(STORAGE_PREFIX + programId);
  } catch {
    return null;
  }
}
