//! `PendingAuthority` — the proposed next `Config.authority`, at the
//! `["pending_authority"]` PDA. `propose_authority` writes it and
//! `accept_authority` closes it. Fully fixed layout.
//!
//! ```text
//! 0..8   discriminator
//! 8..40  new_authority: Pubkey
//! 40     bump: u8
//! ```

use pinocchio::{error::ProgramError, Address};

use super::{read_address, write_address};
use crate::consts::{ACC_PENDING_AUTHORITY, PENDING_AUTHORITY_SIZE};
use crate::errors::{fw, ACCOUNT_DID_NOT_DESERIALIZE};

const O_NEW_AUTHORITY: usize = 8;
const O_BUMP: usize = 40;

/// Length check after the discriminator check: a short account fails like
/// Anchor's deserializer (AccountDidNotDeserialize, 3003) instead of
/// panicking on an out-of-range read.
#[inline(always)]
pub fn validate(data: &[u8]) -> Result<(), ProgramError> {
    if data.len() < PENDING_AUTHORITY_SIZE {
        return Err(fw(ACCOUNT_DID_NOT_DESERIALIZE));
    }
    Ok(())
}

#[inline(always)]
pub fn new_authority(data: &[u8]) -> Address {
    read_address(data, O_NEW_AUTHORITY)
}

#[inline(always)]
pub fn set_new_authority(data: &mut [u8], value: &Address) {
    write_address(data, O_NEW_AUTHORITY, value);
}

#[inline(always)]
pub fn bump(data: &[u8]) -> u8 {
    data[O_BUMP]
}

/// Writes a fresh `PendingAuthority` into a zeroed account buffer.
pub fn init(data: &mut [u8], new_authority: &Address, bump: u8) {
    debug_assert_eq!(data.len(), PENDING_AUTHORITY_SIZE);
    data[0..8].copy_from_slice(&ACC_PENDING_AUTHORITY);
    write_address(data, O_NEW_AUTHORITY, new_authority);
    data[O_BUMP] = bump;
}
