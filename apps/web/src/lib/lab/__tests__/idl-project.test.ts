import { describe, it, expect } from "vitest";
import { strFromU8, unzipSync } from "fflate";
import { HARNESS_MARKER } from "@/lib/challenge/harness";
import {
  buildIdlProjectFiles,
  buildIdlProjectZip,
  IDL_PROJECT_ANCHOR_VERSION,
} from "../idl-project";

const PROGRAM_ID = "GDDMwNyyx8uB6zrqwBFHjLLG3TBYk2F8Az4yrQC5RzMp";

const SOURCE = [
  "use anchor_lang::prelude::*;",
  "",
  'declare_id!("11111111111111111111111111111111");',
  "",
  "#[program]",
  "pub mod first_program {",
  "    use super::*;",
  "    pub fn ping(_ctx: Context<Ping>) -> Result<()> { Ok(()) }",
  "}",
  "",
  "#[derive(Accounts)]",
  "pub struct Ping {}",
  "",
  "// ─────────────────────────────",
  HARNESS_MARKER,
  "mod verify { use super::*; }",
].join("\n");

describe("buildIdlProjectFiles", () => {
  const files = buildIdlProjectFiles(SOURCE, PROGRAM_ID);
  const lib = files["programs/academy-program/src/lib.rs"]!;

  it("carries the program id the build used", () => {
    expect(lib).toContain(`declare_id!("${PROGRAM_ID}");`);
    expect(lib).not.toContain("11111111111111111111111111111111");
    expect(files["Anchor.toml"]).toContain(`academy_program = "${PROGRAM_ID}"`);
  });

  it("names the program for localnet, so the CLI keeps the program id", () => {
    expect(files["Anchor.toml"]).toContain(
      `[programs.localnet]\nacademy_program = "${PROGRAM_ID}"`
    );
  });

  it("declares the cfg names the Anchor macros use, so the build prints no warning", () => {
    const cargo = files["programs/academy-program/Cargo.toml"]!;
    for (const feature of ["anchor-debug", "custom-heap", "custom-panic"]) {
      expect(cargo).toContain(`${feature} = []`);
    }
    expect(cargo).toContain(`check-cfg = ['cfg(target_os, values("solana"))']`);
  });

  it("leaves out the verification harness", () => {
    expect(lib).not.toContain(HARNESS_MARKER);
    expect(lib).not.toContain("mod verify");
    expect(lib).not.toContain("_verify");
    expect(lib.trimEnd().endsWith("pub struct Ping {}")).toBe(true);
  });

  it("pins the build server's Anchor version, with the idl-build feature", () => {
    const cargo = files["programs/academy-program/Cargo.toml"]!;
    expect(IDL_PROJECT_ANCHOR_VERSION).toBe("1.1.2");
    expect(cargo).toContain('anchor-lang = { version = "=1.1.2"');
    expect(cargo).toContain('idl-build = ["anchor-lang/idl-build"]');
    expect(files["Anchor.toml"]).toContain('anchor_version = "1.1.2"');
  });

  it("is a one-program Anchor workspace", () => {
    expect(Object.keys(files).sort()).toEqual([
      "Anchor.toml",
      "Cargo.toml",
      "programs/academy-program/Cargo.toml",
      "programs/academy-program/src/lib.rs",
    ]);
    expect(files["Cargo.toml"]).toContain('members = ["programs/*"]');
  });
});

describe("buildIdlProjectZip", () => {
  it("holds the same four files under one folder", () => {
    const unzipped = unzipSync(buildIdlProjectZip(SOURCE, PROGRAM_ID));
    const files = buildIdlProjectFiles(SOURCE, PROGRAM_ID);
    expect(Object.keys(unzipped).sort()).toEqual(
      Object.keys(files)
        .map((path) => `academy-program/${path}`)
        .sort()
    );
    for (const [path, content] of Object.entries(files)) {
      expect(strFromU8(unzipped[`academy-program/${path}`]!)).toBe(content);
    }
  });

  it("stamps the files with the time of the download", () => {
    const now = new Date(2026, 11, 4, 9, 30, 0);
    const zip = buildIdlProjectZip(SOURCE, PROGRAM_ID, now);
    // Local file header: the DOS date is at byte 12.
    const date = new DataView(zip.buffer, zip.byteOffset).getUint16(12, true);
    expect((date >> 9) + 1980).toBe(2026);
    expect((date >> 5) & 0x0f).toBe(12);
    expect(date & 0x1f).toBe(4);
    expect(zip).toEqual(buildIdlProjectZip(SOURCE, PROGRAM_ID, now));
    expect(zip).not.toEqual(
      buildIdlProjectZip(SOURCE, PROGRAM_ID, new Date(2026, 11, 5, 9, 30, 0))
    );
  });
});
