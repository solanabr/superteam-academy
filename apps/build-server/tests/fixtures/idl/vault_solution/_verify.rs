use super::*;
// ─────────────────────────────────────────────────────────────────────────────
// VERIFICATION HARNESS — DO NOT EDIT ANYTHING BELOW THIS LINE.
// A TYPE check: it compiles only if `VaultState` stores the authority, the balance,
// and BOTH canonical bumps — the fields `initialize` writes and `withdraw` signs with.
// ─────────────────────────────────────────────────────────────────────────────
#[doc(hidden)]
#[allow(dead_code)]
mod verify {
    use super::*;

    fn vault_state_fields(s: &VaultState) -> (Pubkey, u64, u8, u8) {
        (s.authority, s.balance, s.vault_bump, s.state_bump)
    }
}
