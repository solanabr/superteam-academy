//! `accept_authority()` — second step of an authority handoff. The key that
//! `propose_authority` wrote signs and becomes `Config.authority`. The
//! `["pending_authority"]` PDA closes, and its rent goes back to the outgoing
//! authority, which paid it: only the authority proposes, and nothing else
//! changes the authority while a proposal is open.
//! Accounts: config (mut, PDA) | pending_authority (mut, PDA, stored bump,
//! close = authority) | authority (mut, == config.authority @ Unauthorized) |
//! new_authority (signer, == pending_authority.new_authority @ Unauthorized).

use pinocchio::{AccountView, ProgramResult};

use crate::consts::*;
use crate::cpi::system::close_account;
use crate::errors::AcademyError;
use crate::validation as v;
use crate::{events, state, take_accounts};

pub fn process(accounts: &mut [AccountView], _data: &[u8]) -> ProgramResult {
    take_accounts!([config, pending_authority, authority, new_authority] = accounts);

    // -- extraction phase ----------------------------------------------------
    v::expect_account(config, &ACC_CONFIG)?;
    v::expect_account(pending_authority, &ACC_PENDING_AUTHORITY)?;
    v::expect_signer(new_authority)?;

    // -- constraint phase ----------------------------------------------------
    v::expect_config_pda(config)?;
    v::expect_writable(config)?;
    let proposed = {
        let d = pending_authority.try_borrow()?;
        state::pending_authority::validate(&d)?;
        let bump = [state::pending_authority::bump(&d)];
        v::expect_pda(pending_authority, &[PENDING_AUTHORITY_SEED, &bump])?;
        state::pending_authority::new_authority(&d)
    };
    v::expect_writable(pending_authority)?;
    {
        let cfg = config.try_borrow()?;
        v::expect_key(
            authority,
            &state::config::authority(&cfg),
            AcademyError::Unauthorized,
        )?;
    }
    v::expect_writable(authority)?;
    v::expect_key(new_authority, &proposed, AcademyError::Unauthorized)?;

    // -- handler ---------------------------------------------------------------
    {
        let mut cfg = config.try_borrow_mut()?;
        state::config::set_authority(&mut cfg, &proposed);
    }
    close_account(pending_authority, authority)?;

    events::emit_config_updated("authority", v::now()?);
    Ok(())
}
