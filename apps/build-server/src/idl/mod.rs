//! The `idl` of the build response.
//!
//! After a build passes, the server reads the program's IDL from the request files, the
//! way `anchor idl build` writes it for anchor-lang 1.1.2 (IDL spec 0.1.0). It reads
//! the source text only, with anchor-syn's parser compiled into this server: it runs
//! no build script, no proc macro, no cargo, no test binary and no new process, and it
//! writes no file and opens no connection. The IDL step never changes `success`,
//! `stderr` or `diagnostics`.
//!
//! The emitter reads the crate that rustc compiles: `/src/lib.rs`, plus `/src/name.rs`
//! for each `mod name;` in `/src/lib.rs`, read as the content of module `name`. A module
//! file goes through the same checks as `/src/lib.rs`. A request file that no `mod`
//! declares is not read, because rustc does not compile it (the web app's cache nonce
//! file `/src/_nonce.rs`, for example).
//!
//! The emitter reads a bare name through tables of the whole crate, so it accepts only
//! the `use` forms that keep a bare name to one meaning:
//! - `use anchor_lang::prelude::*;`
//! - `use super::*;` and `use crate::*;`
//! - an import of names, with no rename, from a crate in `emitter::EXTERN_CRATES`
//!   (`use anchor_lang::system_program::{transfer, Transfer};`), when no name is also
//!   a name of the prelude, of Anchor (`ANCHOR_NAMES`) or of an item or module of the
//!   crate.
//!
//! Every other `use` gives `idl: null`.
//!
//! A wrong IDL is worse than none. When the emitter cannot read an item exactly, the
//! response has `idl: null` for the whole program. That happens for:
//! - a request with no `/src/lib.rs`, or with one path twice;
//! - a `mod name;` that is not in `/src/lib.rs`, that has a `#[path]` or `#[program]`
//!   attribute, that `/src/lib.rs` declares twice, whose `/src/name.rs` is not in the
//!   request, or that also has a `/src/name/mod.rs` in the request;
//! - generic parameters on an accounts struct or on a type in the IDL, and generic
//!   type aliases;
//! - zero-copy (`#[account(zero_copy)]`, `#[zero_copy]`, `AccountLoader`), `#[repr]`
//!   and bytemuck types, also as the type of a field or an argument;
//! - item macros, which can make items the emitter does not see: `macro_rules!`,
//!   `declare_program!` and every other macro in item position except `declare_id!`;
//! - a `#[cfg]` or `#[cfg_attr]` attribute, a raw identifier (`r#name`), or an
//!   identifier longer than `MAX_IDENT_BYTES`, anywhere in a file the emitter reads;
//! - a `use` outside the forms above, and `extern crate`;
//! - a module with the name of a prelude or Anchor name (`clock`, `system_program`), a
//!   module and an item with one name, and a crate type with the name of a built-in
//!   type (`String`, `Pubkey`, `Option`, `u8`, ..);
//! - a crate item that the IDL names and that has the name of an `anchor_lang::prelude`
//!   item, because a module that imports only the prelude reads the prelude's item;
//! - a field of type `UncheckedAccount` or `AccountInfo` in a `#[derive(Accounts)]`
//!   struct with no `/// CHECK:` doc, which `anchor idl build` refuses;
//! - a custom discriminator that is not a literal (`discriminator = MY_DISC`), and an
//!   account namespace (`#[account("ns")]`);
//! - discriminators that `anchor idl build` refuses: an empty one, two where one starts
//!   with the other, an account discriminator of zeros only, or one that the `zero`
//!   constraint can take for another account;
//! - a doc line or an error message that is a whole path (`state::Full`), which
//!   `anchor idl build` rewrites;
//! - an IDL type from another crate or behind a path (`state::Config`), a tuple, a
//!   reference, an array whose length is not a literal, or a type with no
//!   `AnchorSerialize`;
//! - an account address that needs evaluation: a program other than `System`, or an
//!   `address = ..` other than `ID`, `crate::ID`, `id()`, `crate::id()` or a
//!   `pubkey!` const of the crate;
//! - `System`, a sysvar, `ID` or `id` that the crate defines itself;
//! - a const that a seed or an `address` reads, when a function of the crate has the
//!   same name;
//! - a seed that `anchor idl build` runs and that reads a bare `accounts` or `types`,
//!   which there means a parameter of its own function;
//! - `LazyAccount`, `InterfaceAccount`, `Migration`, associated-token constraints and
//!   `#[event_cpi]`;
//! - two items with one name, more than one `#[program]` or `#[error_code]`, no
//!   `#[program]`, or no `declare_id!` in the crate root;
//! - an IDL past one of the output bounds: `MAX_COMPOSITE_DEPTH`, `MAX_ACCOUNT_ITEMS`,
//!   `MAX_TYPE_DEPTH` or `MAX_IDL_BYTES`;
//! - a file of more than `MAX_SOURCE_BYTES`, nesting deeper than `MAX_NESTING_DEPTH`, a
//!   parse error, a panic in the parser, or no answer within `EMITTER_TIME_LIMIT`.
//!
//! Two parts are left out of an IDL that the emitter otherwise reads exactly:
//! - the `pda` of an account whose seeds need evaluation (`Vault::SEED`, a function
//!   call, a const that is not a literal): the call panel asks for that address;
//! - `constants`, which the call panel does not read.

mod emitter;
mod tokens;

use crate::cache::Files;
use anyhow::{anyhow, bail, Result};
use serde_json::value::RawValue;
use std::collections::BTreeMap;
use std::time::Duration;
use tokio::sync::OwnedSemaphorePermit;
use tracing::{debug, info, warn};

/// The largest source file the IDL step reads, in bytes. Each level of the parser's
/// recursion takes at least one byte, so this bounds the stack the emitter thread needs
/// for any file. The largest lesson file has 10 KB.
pub const MAX_SOURCE_BYTES: usize = 16 * 1024;

/// The deepest nesting the IDL step reads, as `tokens::scan` counts it.
pub const MAX_NESTING_DEPTH: usize = 256;

/// The longest identifier the IDL step reads, in bytes. A name in the IDL can repeat at
/// each use of a type alias or an accounts struct, so its length multiplies the IDL
/// size. Rust sets no limit. The identifiers in the lesson fixtures have at most 17
/// bytes, and the longest name of `anchor_lang::prelude` has 27.
pub const MAX_IDENT_BYTES: usize = 128;

// The output bounds. Each source file is small, but the IDL repeats a composite accounts
// struct at each use, and a type alias can add a level of nesting at each step. The
// emitter stops when the IDL it writes passes a bound. Lesson programs use a small part
// of each bound: a composite one or two levels deep, tens of account items, types two or
// three levels deep, IDLs of a few KB.

/// The deepest nesting of composite accounts structs in one instruction.
pub const MAX_COMPOSITE_DEPTH: usize = 16;

/// The most account items (single and composite) in the whole IDL. A transaction can
/// hold some tens of accounts, so 1024 is far above any real program.
pub const MAX_ACCOUNT_ITEMS: usize = 1024;

/// The most steps in one IDL type: each `Option`, `Vec`, `Box`, array and type alias is
/// one step. With `MAX_COMPOSITE_DEPTH` this keeps the IDL JSON less than 128 levels
/// deep, the most that `serde_json` reads back.
pub const MAX_TYPE_DEPTH: usize = 32;

/// The largest IDL, as serialized JSON. The build cache keeps each IDL for its TTL. The
/// largest IDL of the lesson fixtures is under 7 KB.
pub const MAX_IDL_BYTES: usize = 64 * 1024;

/// The stack of the emitter thread. Two tests hold its margin:
/// - `tests::a_full_file_of_any_shape_fits_a_quarter_of_the_emitter_stack`, in an
///   optimized build: a file of `MAX_SOURCE_BYTES`, with no depth check. The shape that
///   needs the most, `&&&..u8` as a type, fits in 52 MiB and not in 50 on arm64, so the
///   margin there is 4.9. CI holds a margin of 4 on x86_64, in a release build with the
///   compiler of the image.
/// - `tests::deep_shapes_at_the_limit_fit_an_eighth_of_the_emitter_stack`, also in a
///   debug build: the deepest inputs that `MAX_NESTING_DEPTH` lets through.
///
/// Only the pages the thread touches take memory.
pub const EMITTER_STACK_BYTES: usize = 256 * 1024 * 1024;

/// How long the build response waits for the IDL.
pub const EMITTER_TIME_LIMIT: Duration = Duration::from_secs(5);

// A panic in the emitter must give `idl: null`. With `panic = "abort"` it would stop
// the server.
#[cfg(panic = "abort")]
compile_error!("the IDL step needs panic = \"unwind\"");

/// The IDL step's answer for a finished build.
#[derive(Debug)]
pub enum Outcome {
    /// The program's IDL, or `None` when the program has no IDL the emitter gives. The
    /// same files give the same answer again, so the build cache keeps the build.
    Answer(Option<Box<RawValue>>),
    /// The emitter did not answer this time: its thread did not start, could not be
    /// joined, or passed the time limit. The response has `idl: null`, and the build
    /// cache does not keep the build, so a later request can get the IDL.
    NoAnswer,
}

impl Outcome {
    /// The build cache may keep the build.
    pub fn answered(&self) -> bool {
        matches!(self, Self::Answer(_))
    }

    /// The IDL for the response.
    pub fn into_idl(self) -> Option<Box<RawValue>> {
        match self {
            Self::Answer(idl) => idl,
            Self::NoAnswer => None,
        }
    }
}

/// The IDL for a finished build. `slot` is the build's concurrency permit; the emitter
/// thread holds it until the thread ends.
pub async fn for_build(success: bool, files: &Files, slot: OwnedSemaphorePermit) -> Outcome {
    if !success {
        return Outcome::Answer(None);
    }
    run_limited(
        files.clone(),
        emit_files,
        slot,
        EMITTER_STACK_BYTES,
        EMITTER_TIME_LIMIT,
    )
    .await
}

/// Reads the IDL of the crate in the request files. Runs on the emitter thread.
///
/// The IDL leaves the thread as JSON text. The server keeps, copies and sends that text
/// as it is, so no other thread walks the IDL's nesting.
fn emit_files(files: &Files) -> Result<Box<RawValue>> {
    let mut by_path = BTreeMap::new();
    for [path, content] in files {
        // The build writes the files in order and the last copy wins. With one copy of
        // each path, the emitter reads the file the build compiles.
        if by_path.insert(path.as_str(), content.as_str()).is_some() {
            bail!("the request has {path} twice");
        }
    }
    let root = by_path
        .get("/src/lib.rs")
        .ok_or_else(|| anyhow!("the request has no /src/lib.rs"))?;
    let root = parse_file(root).map_err(|e| anyhow!("/src/lib.rs: {e:#}"))?;
    let mut module_file = |name: &str| -> Result<syn::File> {
        if name == "lib" {
            bail!("module `lib` is /src/lib.rs itself");
        }
        if by_path.contains_key(format!("/src/{name}/mod.rs").as_str()) {
            bail!("module `{name}` also has /src/{name}/mod.rs");
        }
        let path = format!("/src/{name}.rs");
        let source = by_path
            .get(path.as_str())
            .ok_or_else(|| anyhow!("module `{name}`: {path} is not in the request"))?;
        parse_file(source).map_err(|e| anyhow!("{path}: {e:#}"))
    };
    let emitted = emitter::emit(&root, &mut module_file)?;
    for line in &emitted.omitted_pdas {
        debug!("IDL: {line}");
    }
    Ok(RawValue::from_string(emitted.json)?)
}

/// The syntax tree of one source file, after the checks in `tokens::read`.
fn parse_file(source: &str) -> Result<syn::File> {
    Ok(syn::parse2(tokens::read(source)?)?)
}

/// Runs `emit` on the request files on a new thread with `stack` bytes of stack, and
/// waits at most `time_limit` for it.
///
/// A thread cannot be stopped from outside. After the time limit the response goes out
/// with `idl: null` and the thread runs on until it ends. The size caps of the build
/// request, `MAX_SOURCE_BYTES`, `MAX_NESTING_DEPTH` and the output bounds are what bound
/// that work: `emit_files` parses each request file at most once, and the emitter stops
/// at the first output bound it passes. The thread holds `slot`, so it still counts
/// against the build concurrency limit while it runs. A new thread per run also frees
/// proc-macro2's per-thread source map.
async fn run_limited<F>(
    files: Files,
    emit: F,
    slot: OwnedSemaphorePermit,
    stack: usize,
    time_limit: Duration,
) -> Outcome
where
    F: FnOnce(&Files) -> Result<Box<RawValue>> + Send + 'static,
{
    let spawned = std::thread::Builder::new()
        .name("idl-emitter".into())
        .stack_size(stack)
        .spawn(move || {
            let _slot = slot;
            emit(&files)
        });
    let thread = match spawned {
        Ok(thread) => thread,
        Err(e) => {
            warn!(error = %e, "No IDL: the emitter thread did not start");
            return Outcome::NoAnswer;
        }
    };
    // `join()` gives `Err` when the thread panicked: the panic stays in that thread.
    let joined = tokio::time::timeout(
        time_limit,
        tokio::task::spawn_blocking(move || thread.join()),
    )
    .await;
    match joined {
        Ok(Ok(Ok(Ok(idl)))) => Outcome::Answer(Some(idl)),
        Ok(Ok(Ok(Err(reason)))) => {
            info!(reason = %reason, "No IDL for this program");
            Outcome::Answer(None)
        }
        // The emitter reads the files in the same way each time, so a panic is an
        // answer too.
        Ok(Ok(Err(_))) => {
            warn!("No IDL: the emitter panicked");
            Outcome::Answer(None)
        }
        Ok(Err(e)) => {
            warn!(error = %e, "No IDL: the emitter join task failed");
            Outcome::NoAnswer
        }
        Err(_) => {
            warn!("No IDL: the emitter passed its time limit");
            Outcome::NoAnswer
        }
    }
}

#[cfg(test)]
mod tests;
