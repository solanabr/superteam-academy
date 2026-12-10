//! Spike sample: a small Anchor 1.1.2 teaching-style program.
use anchor_lang::prelude::*;

declare_id!("Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS");

pub const NOTE_SEED: &[u8] = b"note";

#[program]
pub mod counter_lab {
    use super::*;

    /// Create the counter PDA for the signer.
    pub fn initialize(
        ctx: Context<Initialize>,
        start: u64,
        label: String,
        config: Config,
    ) -> Result<()> {
        let counter = &mut ctx.accounts.counter;
        counter.authority = ctx.accounts.user.key();
        counter.count = start;
        counter.bump = ctx.bumps.counter;
        counter.label = label;
        counter.config = config;
        Ok(())
    }

    pub fn increment(ctx: Context<Update>, amount: u64) -> Result<()> {
        let counter = &mut ctx.accounts.counter;
        require!(!counter.config.paused, CounterError::Paused);
        counter.count = counter
            .count
            .checked_add(amount)
            .ok_or(CounterError::Overflow)?;
        emit!(CounterChanged {
            counter: counter.key(),
            count: counter.count,
        });
        Ok(())
    }

    pub fn create_note(
        ctx: Context<CreateNote>,
        id: u64,
        body: String,
        tags: Vec<u8>,
        pinned: Option<bool>,
    ) -> Result<()> {
        let note = &mut ctx.accounts.note;
        note.owner = ctx.accounts.user.key();
        note.id = id;
        note.body = body;
        note.tags = tags;
        note.pinned = pinned.unwrap_or(false);
        Ok(())
    }
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(
        init,
        payer = user,
        space = 8 + Counter::INIT_SPACE,
        seeds = [b"counter", user.key().as_ref()],
        bump
    )]
    pub counter: Account<'info, Counter>,
    #[account(mut)]
    pub user: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Update<'info> {
    #[account(mut, has_one = authority)]
    pub counter: Account<'info, Counter>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct CreateNote<'info> {
    #[account(
        init,
        payer = user,
        space = 8 + Note::INIT_SPACE,
        seeds = [NOTE_SEED, user.key().as_ref(), &id.to_le_bytes()],
        bump
    )]
    pub note: Account<'info, Note>,
    #[account(mut)]
    pub user: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[account]
#[derive(InitSpace)]
pub struct Counter {
    pub authority: Pubkey,
    pub count: u64,
    pub bump: u8,
    #[max_len(32)]
    pub label: String,
    pub config: Config,
}

#[account]
#[derive(InitSpace)]
pub struct Note {
    pub owner: Pubkey,
    pub id: u64,
    #[max_len(200)]
    pub body: String,
    #[max_len(8)]
    pub tags: Vec<u8>,
    pub pinned: bool,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct Config {
    pub step: u32,
    pub mode: Mode,
    pub paused: bool,
    pub limits: [u16; 2],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub enum Mode {
    Up,
    Down,
    Custom { step: u16 },
}

#[error_code]
pub enum CounterError {
    #[msg("The counter is paused")]
    Paused,
    #[msg("The counter overflowed")]
    Overflow,
}

#[event]
pub struct CounterChanged {
    pub counter: Pubkey,
    pub count: u64,
}
