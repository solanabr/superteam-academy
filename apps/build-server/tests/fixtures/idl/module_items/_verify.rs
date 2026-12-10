use super::*;
/// Sent after a ping.
#[event]
pub struct Pinged {
    pub by: Pubkey,
    pub kind: PingKind,
}

/// How often the caller pinged.
#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub enum PingKind {
    First,
    Again { count: u64 },
}

#[error_code]
pub enum PingError {
    #[msg("Too many pings")]
    TooMany,
    Late,
}

// ─────────────────────────────────────────────────────────────────────────────
// VERIFICATION HARNESS — DO NOT EDIT ANYTHING BELOW THIS LINE.
// It is a TYPE check: it compiles only if `ping` and `Ping` exist with exactly the
// names and signatures the lesson asks for. It never runs your instruction.
// ─────────────────────────────────────────────────────────────────────────────
#[doc(hidden)]
#[allow(dead_code)]
mod verify {
    use super::*;

    fn accounts() -> Ping {
        Ping {}
    }

    const PING: for<'info> fn(Context<'info, Ping>) -> Result<()> = first_program::ping;
}
