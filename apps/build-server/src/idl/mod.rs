//! The `idl` of the build response.
//!
//! After a build passes, the server reads the program's IDL from `/src/lib.rs`, the
//! way `anchor idl build` writes it for anchor-lang 1.1.2 (IDL spec 0.1.0). It reads
//! the source text only, with anchor-syn's parser compiled into this server: it runs
//! no build script, no proc macro, no cargo, no test binary and no new process, and it
//! writes no file and opens no connection. The IDL step never changes `success`,
//! `stderr` or `diagnostics`.
//!
//! A wrong IDL is worse than none. When the emitter cannot read an item exactly, the
//! response has `idl: null` for the whole program. That happens for:
//! - a request with more than one file, or a `mod name;` whose body is in another file;
//! - generic parameters on an accounts struct or on a type in the IDL, and generic
//!   type aliases;
//! - zero-copy (`#[account(zero_copy)]`, `#[zero_copy]`, `AccountLoader`), `#[repr]`
//!   and bytemuck types;
//! - item macros, which can make items the emitter does not see: `macro_rules!`,
//!   `declare_program!` and every other macro in item position except `declare_id!`;
//! - a `#[cfg]` or `#[cfg_attr]` attribute anywhere in the file;
//! - a custom discriminator that is not a literal (`discriminator = MY_DISC`), and an
//!   account namespace (`#[account("ns")]`);
//! - an IDL type from another crate or behind a path (`state::Config`), a tuple, a
//!   reference, an array whose length is not a literal, or a type with no
//!   `AnchorSerialize`;
//! - an account address that needs evaluation: a program other than `System`, or an
//!   `address = ..` other than `ID`, `crate::ID`, `id()`, `crate::id()` or a
//!   `pubkey!` const of this file;
//! - `System`, a sysvar, `ID` or `id` that the file defines itself or may import from
//!   another crate;
//! - `LazyAccount`, `InterfaceAccount`, `Migration`, associated-token constraints and
//!   `#[event_cpi]`;
//! - two items with one name, more than one `#[program]` or `#[error_code]`, no
//!   `#[program]`, or no `declare_id!` in the crate root;
//! - nesting deeper than `MAX_NESTING_DEPTH`, a parse error, a panic in the parser, or
//!   no answer within `EMITTER_TIME_LIMIT`.
//!
//! Two parts are left out of an IDL that the emitter otherwise reads exactly:
//! - the `pda` of an account whose seeds need evaluation (`Vault::SEED`, a function
//!   call, a const that is not a literal): the call panel asks for that address;
//! - `constants`, which the call panel does not read.

mod emitter;
mod tokens;

use crate::cache::Files;
use anyhow::Result;
use serde_json::Value;
use std::time::Duration;
use tokio::sync::OwnedSemaphorePermit;
use tracing::{debug, info, warn};

/// The deepest nesting the IDL step reads, as `tokens::scan` counts it.
pub const MAX_NESTING_DEPTH: usize = 256;

/// The stack of the emitter thread. In a debug build, each of the 33 deep shapes in
/// `tests::deep_shapes_at_the_limit_fit_the_emitter_stack` runs in 8 MiB at
/// `MAX_NESTING_DEPTH`, and nested blocks need more than 4 MiB. A release build uses
/// less. Only the pages the thread touches take memory.
pub const EMITTER_STACK_BYTES: usize = 64 * 1024 * 1024;

/// How long the build response waits for the IDL.
pub const EMITTER_TIME_LIMIT: Duration = Duration::from_secs(5);

// A panic in the emitter must give `idl: null`. With `panic = "abort"` it would stop
// the server.
#[cfg(panic = "abort")]
compile_error!("the IDL step needs panic = \"unwind\"");

/// The IDL for a finished build, or `None`. `slot` is the build's concurrency permit;
/// the emitter thread holds it until the thread ends.
pub async fn for_build(success: bool, files: &Files, slot: OwnedSemaphorePermit) -> Option<Value> {
    if !success {
        return None;
    }
    let source = match files.as_slice() {
        [[path, content]] if path == "/src/lib.rs" => content.clone(),
        _ => {
            info!("No IDL: the request has files other than /src/lib.rs");
            return None;
        }
    };
    run_limited(source, emit_json, slot, EMITTER_TIME_LIMIT).await
}

/// Reads the IDL of one source file. Runs on the emitter thread.
fn emit_json(source: &str) -> Result<Value> {
    let tokens = tokens::read(source)?;
    let file: syn::File = syn::parse2(tokens)?;
    let emitted = emitter::emit(&file)?;
    for line in &emitted.omitted_pdas {
        debug!("IDL: {line}");
    }
    Ok(serde_json::to_value(&emitted.idl)?)
}

/// Runs `emit` on a new thread with `EMITTER_STACK_BYTES` of stack, and waits at most
/// `time_limit` for it.
///
/// A thread cannot be stopped from outside. After the time limit the response goes out
/// with `idl: null` and the thread runs on until the parse ends; the input size cap of
/// the build and `MAX_NESTING_DEPTH` are what bound that work. The thread holds `slot`,
/// so it still counts against the build concurrency limit while it runs. A new thread
/// per run also frees proc-macro2's per-thread source map.
async fn run_limited<F>(
    source: String,
    emit: F,
    slot: OwnedSemaphorePermit,
    time_limit: Duration,
) -> Option<Value>
where
    F: FnOnce(&str) -> Result<Value> + Send + 'static,
{
    let spawned = std::thread::Builder::new()
        .name("idl-emitter".into())
        .stack_size(EMITTER_STACK_BYTES)
        .spawn(move || {
            let _slot = slot;
            emit(&source)
        });
    let thread = match spawned {
        Ok(thread) => thread,
        Err(e) => {
            warn!(error = %e, "No IDL: the emitter thread did not start");
            return None;
        }
    };
    // `join()` gives `Err` when the thread panicked: the panic stays in that thread.
    let joined = tokio::time::timeout(
        time_limit,
        tokio::task::spawn_blocking(move || thread.join()),
    )
    .await;
    match joined {
        Ok(Ok(Ok(Ok(idl)))) => Some(idl),
        Ok(Ok(Ok(Err(reason)))) => {
            info!(reason = %reason, "No IDL for this program");
            None
        }
        Ok(Ok(Err(_))) => {
            warn!("No IDL: the emitter panicked");
            None
        }
        Ok(Err(e)) => {
            warn!(error = %e, "No IDL: the emitter join task failed");
            None
        }
        Err(_) => {
            warn!("No IDL: the emitter passed its time limit");
            None
        }
    }
}

#[cfg(test)]
mod tests;
