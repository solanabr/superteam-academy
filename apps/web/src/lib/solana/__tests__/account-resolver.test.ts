import { describe, it, expect, vi, beforeEach } from "vitest";
import { Keypair, PublicKey } from "@solana/web3.js";
import { resolveAccount, type IdlAccountDef } from "../account-resolver";

const h = vi.hoisted(() => ({
  stored: new Map<string, unknown>(),
  saved: [] as string[],
}));

vi.mock("../keypair-storage", () => ({
  loadKeypair: (key: string) => h.stored.get(key) ?? null,
  saveKeypair: (key: string) => {
    h.saved.push(key);
  },
}));

const WALLET = Keypair.generate().publicKey;
const PROGRAM_ID = "GDDMwNyyx8uB6zrqwBFHjLLG3TBYk2F8Az4yrQC5RzMp";
const PREFIX = "prefix";
const VAULT_SEED = [118, 97, 117, 108, 116]; // "vault"

function resolve(acc: IdlAccountDef) {
  return resolveAccount(acc, WALLET, PREFIX, PROGRAM_ID);
}

beforeEach(() => {
  h.stored.clear();
  h.saved.length = 0;
});

describe("resolveAccount — PDA seeds", () => {
  it("derives a PDA from const and wallet seeds", () => {
    const result = resolve({
      name: "vault",
      writable: true,
      pda: {
        seeds: [
          { kind: "const", value: VAULT_SEED },
          { kind: "account", path: "user" },
        ],
      },
    });

    const [expected] = PublicKey.findProgramAddressSync(
      [Buffer.from(VAULT_SEED), WALLET.toBuffer()],
      new PublicKey(PROGRAM_ID)
    );
    expect(result.resolved).toBe(true);
    if (!result.resolved) return;
    expect(result.account.source).toBe("pda");
    expect(result.account.pubkey.toBase58()).toBe(expected.toBase58());
  });

  it("leaves a PDA with an arg seed unresolved", () => {
    const result = resolve({
      name: "note",
      writable: true,
      pda: {
        seeds: [
          { kind: "const", value: [110, 111, 116, 101] },
          { kind: "arg", path: "id" },
        ],
      },
    });

    expect(result).toEqual({
      resolved: false,
      unresolved: { name: "note", isSigner: false, isWritable: true },
    });
  });

  it("leaves a PDA with a seed kind it does not know unresolved", () => {
    const seed = { kind: "program", path: "other" } as unknown as NonNullable<
      IdlAccountDef["pda"]
    >["seeds"][number];
    const result = resolve({ name: "config", pda: { seeds: [seed] } });

    expect(result.resolved).toBe(false);
  });

  it("leaves a PDA with a const seed that has no value unresolved", () => {
    const result = resolve({
      name: "config",
      pda: { seeds: [{ kind: "const" }] },
    });

    expect(result.resolved).toBe(false);
  });

  it("leaves a PDA with a seed from another account unresolved", () => {
    const result = resolve({
      name: "vault",
      writable: true,
      pda: {
        seeds: [
          { kind: "const", value: VAULT_SEED },
          { kind: "account", path: "mint" },
        ],
      },
    });

    expect(result.resolved).toBe(false);
  });

  it("does not use a stored key for a PDA it cannot derive", () => {
    h.stored.set(`${PREFIX}-note`, Keypair.generate());

    const result = resolve({
      name: "note",
      writable: true,
      pda: { seeds: [{ kind: "arg", path: "id" }] },
    });

    expect(result.resolved).toBe(false);
  });

  it("does not make a new key for a PDA it cannot derive", () => {
    const result = resolve({
      name: "note",
      writable: true,
      signer: true,
      pda: { seeds: [{ kind: "arg", path: "id" }] },
    });

    expect(result.resolved).toBe(false);
    expect(h.saved).toEqual([]);
  });
});
