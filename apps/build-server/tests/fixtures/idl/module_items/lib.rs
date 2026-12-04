#[allow(dead_code)]
mod _verify;

// Your first Solana program — make it build.
//
// An Anchor program has four parts. Three are here: the prelude, the program id,
// and an (empty) #[program] module. TWO pieces are missing, and the verification
// harness at the bottom already refers to both, so this file does NOT compile as
// shipped. Add them from the pool:
//
//   (p1) a `ping` handler INSIDE `#[program] pub mod first_program`:
//          pub fn ping(_ctx: Context<Ping>) -> Result<()> { msg!("pong from {}", ID); Ok(()) }
//   (p2) the accounts struct it names, at module scope:
//          #[derive(Accounts)] pub struct Ping {}
//
// Put each in the right place; the order inside the module is not graded.

use anchor_lang::prelude::*;

declare_id!("Cv7XRkh4Gmko75pqa6aoJWjCVDh8zDb5uUoMVhnvVDkX"); // replace with `anchor keys list`

#[program]
pub mod first_program {
    use super::*;

    pub fn ping(_ctx: Context<Ping>) -> Result<()> { msg!("pong from {}", ID); Ok(()) }
}

#[derive(Accounts)] pub struct Ping {}
