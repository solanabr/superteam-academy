/**
 * The IDL of a learner's program, as the build server answers it (Anchor IDL
 * spec 0.1.0). It drives the call panel in the learner's own browser. It is
 * never used for grading or completion.
 */
export interface ProgramIdl {
  /** The program's address: the `declare_id!` the program was built with. */
  address: string;
  metadata: { name: string };
  instructions: ProgramIdlInstruction[];
  /** The rest (account types, errors, docs) is read by Anchor's own coders. */
  [key: string]: unknown;
}

export interface ProgramIdlInstruction {
  name: string;
  discriminator: number[];
  accounts: { name: string }[];
  args: { name: string; type: unknown }[];
}

/** The build server's own limit (apps/build-server `MAX_IDL_BYTES`). */
export const MAX_IDL_CHARS = 64 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Eight bytes, or the bytes a program sets itself. */
function isDiscriminator(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
  );
}

/** One account, or a group of them (a nested accounts struct). */
function isAccount(value: unknown): boolean {
  if (!isRecord(value) || !isName(value.name)) return false;
  if (!("accounts" in value)) return true;
  return Array.isArray(value.accounts) && value.accounts.every(isAccount);
}

function isArg(value: unknown): boolean {
  return (
    isRecord(value) &&
    isName(value.name) &&
    (isName(value.type) || isRecord(value.type))
  );
}

function isInstruction(value: unknown): boolean {
  return (
    isRecord(value) &&
    isName(value.name) &&
    isDiscriminator(value.discriminator) &&
    Array.isArray(value.accounts) &&
    value.accounts.every(isAccount) &&
    Array.isArray(value.args) &&
    value.args.every(isArg)
  );
}

/**
 * The value as an IDL the call panel can use, or null. Null is not an error:
 * the build server sends none for a program it cannot read exactly, and the
 * lesson then shows no call panel.
 */
export function readProgramIdl(value: unknown): ProgramIdl | null {
  if (
    !isRecord(value) ||
    !isName(value.address) ||
    !isRecord(value.metadata) ||
    !isName(value.metadata.name) ||
    !Array.isArray(value.instructions) ||
    !value.instructions.every(isInstruction)
  ) {
    return null;
  }
  if (JSON.stringify(value).length > MAX_IDL_CHARS) return null;
  return value as unknown as ProgramIdl;
}
