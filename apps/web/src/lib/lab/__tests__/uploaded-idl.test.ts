// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import {
  checkUploadedIdl,
  forgetIdl,
  MAX_IDL_BYTES,
  readStoredIdl,
  storeIdl,
} from "../uploaded-idl";

const PROGRAM_ID = "GDDMwNyyx8uB6zrqwBFHjLLG3TBYk2F8Az4yrQC5RzMp";
const OTHER_ID = "B7o8NfV81HzjuZFWQTTx3Xdvh77Dqoajwib3kWEnvzJF";

function idl(overrides: Record<string, unknown> = {}) {
  return {
    address: PROGRAM_ID,
    metadata: { name: "academy_program", version: "0.1.0", spec: "0.1.0" },
    instructions: [
      {
        name: "ping",
        discriminator: [173, 0, 94, 236, 73, 133, 225, 153],
        accounts: [],
        args: [],
      },
    ],
    ...overrides,
  };
}

describe("checkUploadedIdl", () => {
  it("accepts an Anchor IDL of the learner's program", () => {
    const check = checkUploadedIdl(JSON.stringify(idl(), null, 2), PROGRAM_ID);
    expect(check.ok).toBe(true);
    if (check.ok) expect(JSON.parse(check.idlJson).address).toBe(PROGRAM_ID);
  });

  it("refuses a file that is not JSON", () => {
    expect(checkUploadedIdl("fn main() {}", PROGRAM_ID)).toEqual({
      ok: false,
      reason: "notJson",
    });
  });

  it("refuses a file over 200 KB before it reads it", () => {
    const big = JSON.stringify(idl({ docs: "x".repeat(MAX_IDL_BYTES) }));
    expect(checkUploadedIdl(big, PROGRAM_ID)).toEqual({
      ok: false,
      reason: "tooLarge",
    });
  });

  it.each([
    ["a JSON array", []],
    ["no address", idl({ address: undefined })],
    ["no metadata name", idl({ metadata: {} })],
    ["no instructions", idl({ instructions: undefined })],
    [
      "the IDL format before Anchor 0.30 (no discriminator)",
      idl({ instructions: [{ name: "ping", accounts: [], args: [] }] }),
    ],
    [
      "a discriminator that is not 8 bytes",
      idl({
        instructions: [
          { name: "ping", discriminator: [1, 2, 300], accounts: [], args: [] },
        ],
      }),
    ],
  ])("refuses %s as not an Anchor IDL", (_name, value) => {
    expect(checkUploadedIdl(JSON.stringify(value), PROGRAM_ID)).toEqual({
      ok: false,
      reason: "notIdl",
    });
  });

  it("refuses the IDL of another program", () => {
    expect(
      checkUploadedIdl(JSON.stringify(idl({ address: OTHER_ID })), PROGRAM_ID)
    ).toEqual({ ok: false, reason: "wrongAddress" });
  });
});

describe("stored IDL", () => {
  beforeEach(() => localStorage.clear());

  it("comes back for its program, and for no other", () => {
    storeIdl(PROGRAM_ID, JSON.stringify(idl()));
    expect(JSON.parse(readStoredIdl(PROGRAM_ID)!).address).toBe(PROGRAM_ID);
    expect(readStoredIdl(OTHER_ID)).toBeNull();
  });

  it("is not used when the stored text no longer passes the check", () => {
    localStorage.setItem(`lab-idl:${PROGRAM_ID}`, '{"address":"x"}');
    expect(readStoredIdl(PROGRAM_ID)).toBeNull();
  });

  it("can be removed", () => {
    storeIdl(PROGRAM_ID, JSON.stringify(idl()));
    forgetIdl(PROGRAM_ID);
    expect(readStoredIdl(PROGRAM_ID)).toBeNull();
  });
});
