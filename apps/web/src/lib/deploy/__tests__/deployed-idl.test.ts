// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { readDeployedIdl, writeDeployedIdl } from "../deployed-idl";
import {
  clearDeployState,
  readDeployIdl,
  saveDeployIdl,
} from "../deploy-state-storage";
import type { ProgramIdl } from "../program-idl";

const SCOPE = { keyPrefix: "B7o8NfV8", courseId: "course-1", lessonId: "l-1" };
const ADDRESS = "GDDMwNyyx8uB6zrqwBFHjLLG3TBYk2F8Az4yrQC5RzMp";
const IDL: ProgramIdl = {
  address: ADDRESS,
  metadata: { name: "first_program" },
  instructions: [
    { name: "ping", discriminator: [1, 2], accounts: [], args: [] },
  ],
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("the deployed program's IDL", () => {
  it("is read back for the same key, lesson and program", () => {
    writeDeployedIdl(SCOPE, IDL);
    expect(readDeployedIdl(SCOPE, ADDRESS)).toEqual(IDL);
  });

  it.each([
    ["another key", { ...SCOPE, keyPrefix: "AAAAAAAA" }, ADDRESS],
    ["another course", { ...SCOPE, courseId: "course-2" }, ADDRESS],
    ["another lesson", { ...SCOPE, lessonId: "l-2" }, ADDRESS],
    ["another program", SCOPE, "11111111111111111111111111111111"],
    ["no key", { ...SCOPE, keyPrefix: "" }, ADDRESS],
  ])("is not given for %s", (_name, scope, programId) => {
    writeDeployedIdl(SCOPE, IDL);
    expect(readDeployedIdl(scope, programId)).toBeNull();
  });

  it("is one entry for each lesson: the next deploy replaces or drops it", () => {
    writeDeployedIdl(SCOPE, IDL);
    writeDeployedIdl(SCOPE, { ...IDL, address: "next" });
    expect(localStorage).toHaveLength(1);
    expect(readDeployedIdl(SCOPE, ADDRESS)).toBeNull();
    writeDeployedIdl(SCOPE, null);
    expect(localStorage).toHaveLength(0);
  });

  it.each([
    ["not JSON"],
    ["null"],
    [JSON.stringify({ ...IDL, instructions: 1 })],
  ])("is not given when the stored value is %s", (raw) => {
    writeDeployedIdl(SCOPE, IDL);
    localStorage.setItem(localStorage.key(0)!, raw);
    expect(readDeployedIdl(SCOPE, ADDRESS)).toBeNull();
  });

  it("is not given, and nothing throws, when storage is blocked", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    writeDeployedIdl(SCOPE, IDL);
    expect(readDeployedIdl(SCOPE, ADDRESS)).toBeNull();
  });
});

describe("the IDL of a deploy in progress", () => {
  it("is kept until the saved deploy is cleared", () => {
    saveDeployIdl(SCOPE, IDL);
    expect(readDeployIdl(SCOPE)).toEqual(IDL);
    clearDeployState(SCOPE);
    expect(readDeployIdl(SCOPE)).toBeNull();
  });

  it("does not outlive a deploy that has none", () => {
    saveDeployIdl(SCOPE, IDL);
    saveDeployIdl(SCOPE, null);
    expect(readDeployIdl(SCOPE)).toBeNull();
  });
});
