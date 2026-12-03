/**
 * An IDL the learner built on their own machine and gave to this page.
 *
 * It is learner-supplied. It drives the call panel in this browser only. It is
 * never sent to the server and never used for grading or completion.
 */

/** The largest IDL file the page reads. */
export const MAX_IDL_BYTES = 200 * 1024;

const STORAGE_PREFIX = "lab-idl:";

export type IdlRefusal = "tooLarge" | "notJson" | "notIdl" | "wrongAddress";

export type IdlCheck =
  | { ok: true; idlJson: string }
  | { ok: false; reason: IdlRefusal };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDiscriminator(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 8 &&
    value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
  );
}

function isInstruction(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    isDiscriminator(value.discriminator) &&
    Array.isArray(value.accounts) &&
    Array.isArray(value.args)
  );
}

/**
 * Check a file's text before the call panel uses it: size, JSON, the shape of
 * an Anchor IDL (0.30 format and later), and an `address` equal to the
 * learner's deployed program.
 */
export function checkUploadedIdl(text: string, programId: string): IdlCheck {
  if (new TextEncoder().encode(text).length > MAX_IDL_BYTES) {
    return { ok: false, reason: "tooLarge" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "notJson" };
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.address !== "string" ||
    !isRecord(parsed.metadata) ||
    typeof parsed.metadata.name !== "string" ||
    parsed.metadata.name.length === 0 ||
    !Array.isArray(parsed.instructions) ||
    !parsed.instructions.every(isInstruction)
  ) {
    return { ok: false, reason: "notIdl" };
  }
  if (parsed.address !== programId) {
    return { ok: false, reason: "wrongAddress" };
  }
  return { ok: true, idlJson: JSON.stringify(parsed) };
}

/** Keep a checked IDL in this browser, under its program. */
export function storeIdl(programId: string, idlJson: string): void {
  try {
    localStorage.setItem(STORAGE_PREFIX + programId, idlJson);
  } catch {
    // Storage is full or blocked: the IDL lasts until the page reloads.
  }
}

/** The stored IDL of a program, checked again on the way out. */
export function readStoredIdl(programId: string): string | null {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + programId);
    if (raw === null) return null;
    const check = checkUploadedIdl(raw, programId);
    return check.ok ? check.idlJson : null;
  } catch {
    return null;
  }
}

export function forgetIdl(programId: string): void {
  try {
    localStorage.removeItem(STORAGE_PREFIX + programId);
  } catch {
    // Nothing to remove.
  }
}
