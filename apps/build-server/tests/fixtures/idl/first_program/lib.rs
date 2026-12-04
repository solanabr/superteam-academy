use anchor_lang::prelude::*;
declare_id!("11111111111111111111111111111111");
#[program]
pub mod first_program {
    use super::*;
    pub fn ping(_ctx: Context<Ping>) -> Result<()> {
        msg!("pong");
        Ok(())
    }
}
#[derive(Accounts)]
pub struct Ping {}
