//! `propose_authority(new_authority)` — first step of an authority handoff.
//! Writes `new_authority` to the `["pending_authority"]` PDA. The key takes
//! the role only when it signs `accept_authority`, so a wrong key never
//! locks the platform. Proposing again replaces the pending key; proposing
//! the current authority and accepting it cancels a handoff.
//! Accounts: config (ro, PDA, has_one authority @ Unauthorized) |
//! pending_authority (mut, PDA, init-if-needed, payer = authority) |
//! authority (signer, mut) | system_program.

use pinocchio::{
    cpi::{Seed, Signer},
    AccountView, ProgramResult,
};

use crate::consts::*;
use crate::cpi::system::create_pda_account;
use crate::errors::AcademyError;
use crate::validation as v;
use crate::{events, state, take_accounts};

pub fn process(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let mut cur = v::Cursor::new(data);
    let new_authority = cur.address()?;

    take_accounts!([config, pending_authority, authority, system_program] = accounts);

    // -- extraction phase ----------------------------------------------------
    v::expect_account(config, &ACC_CONFIG)?;
    v::expect_signer(authority)?;
    v::expect_system_program(system_program)?;

    // -- constraint phase ----------------------------------------------------
    v::expect_config_pda(config)?;
    {
        let cfg = config.try_borrow()?;
        v::expect_key(
            authority,
            &state::config::authority(&cfg),
            AcademyError::Unauthorized,
        )?;
    }
    v::expect_writable(authority)?;
    let bump = v::expect_found_pda(pending_authority, &[PENDING_AUTHORITY_SEED])?;
    v::expect_writable(pending_authority)?;

    // -- handler ---------------------------------------------------------------
    if pending_authority.owned_by(&ID) {
        // A proposal is already open: replace its key.
        let mut d = pending_authority.try_borrow_mut()?;
        v::expect_discriminator(&d, &ACC_PENDING_AUTHORITY)?;
        state::pending_authority::validate(&d)?;
        state::pending_authority::set_new_authority(&mut d, &new_authority);
    } else {
        let bump_seed = [bump];
        let seeds = [Seed::from(PENDING_AUTHORITY_SEED), Seed::from(&bump_seed)];
        create_pda_account(
            authority,
            pending_authority,
            PENDING_AUTHORITY_SIZE,
            &ID,
            &Signer::from(&seeds),
        )?;
        let mut d = pending_authority.try_borrow_mut()?;
        state::pending_authority::init(&mut d, &new_authority, bump);
    }

    events::emit_config_updated("pending_authority", v::now()?);
    Ok(())
}
