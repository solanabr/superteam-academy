//! Spike sample 2: constructs that are harder for a static IDL generator.
use anchor_lang::prelude::*;

declare_id!("Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS");

/// Type alias used as an argument type and a field type.
pub type Amount = u64;

pub const ADMIN: Pubkey = pubkey!("Vote111111111111111111111111111111111111111");

#[constant]
pub const MAX_DEPOSIT: u64 = 1_000;

#[program]
pub mod traps_lab {
    use super::*;

    pub fn open_vault(ctx: Context<OpenVault>, limit: Amount, pair: Pair) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        vault.owner = ctx.accounts.owner.key();
        vault.limit = limit;
        vault.pair = pair;
        vault.bump = ctx.bumps.vault;
        Ok(())
    }

    /// Custom instruction discriminator and a return value.
    #[instruction(discriminator = [1, 2, 3, 4])]
    pub fn deposit(ctx: Context<Deposit>, amount: Amount) -> Result<u64> {
        let vault = &mut ctx.accounts.shared.vault;
        require!(amount <= MAX_DEPOSIT, TrapError::TooMuch);
        vault.total = vault
            .total
            .checked_add(amount)
            .ok_or(TrapError::TooMuch)?;
        emit!(Deposited {
            vault: vault.key(),
            amount,
        });
        Ok(vault.total)
    }

    pub fn close_vault(_ctx: Context<CloseVault>) -> Result<()> {
        Ok(())
    }
}

#[derive(Accounts)]
pub struct OpenVault<'info> {
    // Seed from an associated const: `anchor idl build` evaluates it at run time.
    #[account(
        init,
        payer = owner,
        space = 128,
        seeds = [Vault::SEED, owner.key().as_ref()],
        bump
    )]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: only compared with the constant address.
    #[account(address = ADMIN)]
    pub admin: UncheckedAccount<'info>,
    pub clock: Sysvar<'info, Clock>,
    pub system_program: Program<'info, System>,
}

/// Composite accounts group.
#[derive(Accounts)]
pub struct Shared<'info> {
    #[account(mut, seeds = [b"vault", vault.owner.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    pub shared: Shared<'info>,
    pub depositor: Signer<'info>,
    pub referrer: Option<Account<'info, Vault>>,
}

#[derive(Accounts)]
pub struct CloseVault<'info> {
    #[account(mut, close = owner, has_one = owner)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub owner: Signer<'info>,
}

#[account(discriminator = [7])]
pub struct Vault {
    pub owner: Pubkey,
    pub limit: Amount,
    pub total: u64,
    pub pair: Pair,
    pub bump: u8,
}

impl Vault {
    pub const SEED: &'static [u8] = b"vault";
}

/// Tuple struct.
#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct Pair(pub u8, pub u16);

#[error_code]
pub enum TrapError {
    #[msg("Too much")]
    TooMuch,
    NoMessage = 10,
}

#[event(discriminator = [9])]
pub struct Deposited {
    pub vault: Pubkey,
    pub amount: Amount,
}
