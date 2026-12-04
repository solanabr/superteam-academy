import { strToU8, zipSync } from "fflate";
import { splitHarness } from "@/lib/challenge/harness";
import { setDeclareId } from "@/lib/challenge/declare-id";

/**
 * The project a learner downloads to build the IDL of their program on their
 * own machine. It mirrors the build server's template (`apps/build-server/
 * programs/Cargo.toml`): the same crate name and the same Anchor version, so
 * the IDL describes the program that was built.
 */

/** The Anchor version of the build server's template. */
export const IDL_PROJECT_ANCHOR_VERSION = "1.1.2";
/** The build server's crate name. The IDL takes its name from the `#[program]` module. */
export const IDL_PROJECT_CRATE = "academy-program";
export const IDL_PROJECT_ZIP_NAME = "academy-program.zip";

const PROGRAM_DIR = `programs/${IDL_PROJECT_CRATE}`;

const WORKSPACE_CARGO_TOML = `[workspace]
members = ["programs/*"]
resolver = "2"

[profile.release]
overflow-checks = true
`;

const PROGRAM_CARGO_TOML = `[package]
name = "${IDL_PROJECT_CRATE}"
version = "0.1.0"
edition = "2021"

[lib]
crate-type = ["cdylib", "lib"]
name = "academy_program"

[features]
default = []
cpi = ["no-entrypoint"]
no-entrypoint = []
no-idl = []
no-log-ix-name = []
idl-build = ["anchor-lang/idl-build"]
anchor-debug = []
custom-heap = []
custom-panic = []

[dependencies]
anchor-lang = { version = "=${IDL_PROJECT_ANCHOR_VERSION}", features = ["init-if-needed"] }
borsh = "1.5.7"

[lints.rust]
unexpected_cfgs = { level = "warn", check-cfg = ['cfg(target_os, values("solana"))'] }
`;

/**
 * `[programs.localnet]` must be present. Without it the Anchor CLI makes a new
 * program key on the first build and writes it over `declare_id!`, and the IDL
 * then carries an address that is not the deployed program's.
 */
function anchorToml(programId: string): string {
  return `[toolchain]
anchor_version = "${IDL_PROJECT_ANCHOR_VERSION}"

[features]
resolution = true
skip-lint = false

[programs.localnet]
academy_program = "${programId}"

[programs.devnet]
academy_program = "${programId}"

[provider]
cluster = "devnet"
wallet = "~/.config/solana/id.json"
`;
}

/**
 * The project's files, path to content. `source` is the learner's file from
 * the editor; the lesson's verification harness is left out, and
 * `declare_id!` is set to `programId`.
 */
export function buildIdlProjectFiles(
  source: string,
  programId: string
): Record<string, string> {
  const body = splitHarness(source).body.trimEnd();
  return {
    "Anchor.toml": anchorToml(programId),
    "Cargo.toml": WORKSPACE_CARGO_TOML,
    [`${PROGRAM_DIR}/Cargo.toml`]: PROGRAM_CARGO_TOML,
    [`${PROGRAM_DIR}/src/lib.rs`]: `${setDeclareId(body, programId)}\n`,
  };
}

/**
 * The project as a zip, made in the browser. The files carry the time of the
 * download: a build tool that compares file times then sees a new download as
 * changed, also when it is unzipped over an older copy.
 */
export function buildIdlProjectZip(
  source: string,
  programId: string,
  now: Date = new Date()
): Uint8Array {
  const files = buildIdlProjectFiles(source, programId);
  return zipSync(
    Object.fromEntries(
      Object.entries(files).map(([path, content]) => [
        `${IDL_PROJECT_CRATE}/${path}`,
        strToU8(content),
      ])
    ),
    { mtime: now }
  );
}
