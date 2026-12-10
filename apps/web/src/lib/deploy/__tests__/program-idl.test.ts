import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { BorshCoder, type Idl } from "@coral-xyz/anchor";
import { MAX_IDL_CHARS, readProgramIdl } from "../program-idl";

/** The IDLs the build server's own tests hold: real `anchor idl build` output. */
const GOLDEN = resolve(
  __dirname,
  "../../../../../build-server/tests/fixtures/idl"
);

function golden(fixture: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(`${GOLDEN}/${fixture}/expected.json`, "utf8")
  ) as Record<string, unknown>;
}

const IDL = golden("vault_solution");

/** `IDL` with its first instruction changed. */
function withInstruction(change: Record<string, unknown>) {
  const [first, ...rest] = IDL.instructions as Record<string, unknown>[];
  return { ...IDL, instructions: [{ ...first, ...change }, ...rest] };
}

describe("readProgramIdl", () => {
  it.each([
    "first_program",
    "first_lesson_deploy",
    "anchor_counter",
    "counter_lab",
    "traps_lab",
    "module_items",
    "vault_solution",
  ])("reads the build server's IDL of %s, and Anchor's coder takes it", (f) => {
    const idl = readProgramIdl(golden(f));
    expect(idl).toEqual(golden(f));
    const coder = new BorshCoder(idl as unknown as Idl);
    for (const ix of idl!.instructions.filter((i) => i.args.length === 0)) {
      expect([...coder.instruction.encode(ix.name, {})]).toEqual(
        ix.discriminator
      );
    }
  });

  it.each([
    ["nothing", undefined],
    ["null, the server's answer for a program it cannot read", null],
    ["a string", JSON.stringify(IDL)],
    ["a list", [IDL]],
    ["no address", { ...IDL, address: undefined }],
    ["no name", { ...IDL, metadata: { spec: "0.1.0" } }],
    ["no instruction list", { ...IDL, instructions: {} }],
    ["an instruction that is null", { ...IDL, instructions: [null] }],
    ["an instruction with no name", withInstruction({ name: "" })],
    ["no discriminator", withInstruction({ discriminator: [] })],
    ["a discriminator past a byte", withInstruction({ discriminator: [256] })],
    ["an account that is null", withInstruction({ accounts: [null] })],
    ["an account that is a string", withInstruction({ accounts: ["owner"] })],
    ["an account with no name", withInstruction({ accounts: [{}] })],
    [
      "a group of accounts with one that is null",
      withInstruction({ accounts: [{ name: "group", accounts: [null] }] }),
    ],
    [
      "a group of accounts that is not a list",
      withInstruction({ accounts: [{ name: "group", accounts: {} }] }),
    ],
    ["an argument that is null", withInstruction({ args: [null] })],
    ["an argument that is a string", withInstruction({ args: ["amount"] })],
    ["an argument with no type", withInstruction({ args: [{ name: "a" }] })],
  ])("gives null for %s", (_name, value) => {
    expect(readProgramIdl(value)).toBeNull();
  });

  it("gives null past the size limit", () => {
    const size = JSON.stringify({ ...IDL, docs: [""] }).length;
    const at = { ...IDL, docs: ["x".repeat(MAX_IDL_CHARS - size)] };
    expect(JSON.stringify(at)).toHaveLength(MAX_IDL_CHARS);
    expect(readProgramIdl(at)).not.toBeNull();
    const over = { ...IDL, docs: ["x".repeat(MAX_IDL_CHARS - size + 1)] };
    expect(readProgramIdl(over)).toBeNull();
  });

  it("takes a discriminator a program sets itself", () => {
    expect(readProgramIdl(withInstruction({ discriminator: [7] }))).not.toBe(
      null
    );
  });
});
