//! Two-step `Config.authority` handoff in LiteSVM: `propose_authority` writes
//! the `["pending_authority"]` PDA, and the proposed key must sign
//! `accept_authority` before it holds the role. `update_config` no longer
//! changes the authority (6038).

use onchain_academy_differential::ixs;
use onchain_academy_differential::scenario::{Ctx, SOL};
use solana_sdk::account::Account;
use solana_sdk::instruction::AccountMeta;
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::Keypair;
use solana_sdk::signer::Signer;

const UNAUTHORIZED: u32 = 6000;
const TWO_STEP_AUTHORITY_HANDOFF: u32 = 6038;
const CONSTRAINT_MUT: u32 = 2000;
const CONSTRAINT_SEEDS: u32 = 2006;
const ACCOUNT_NOT_SIGNER: u32 = 3010;
const ACCOUNT_NOT_INITIALIZED: u32 = 3012;

const PENDING_AUTHORITY_SIZE: usize = 41;
const ACC_PENDING_AUTHORITY: [u8; 8] = [108, 91, 208, 174, 216, 189, 207, 93];

fn config_authority(ctx: &Ctx) -> Pubkey {
    let account = ctx
        .h
        .svm
        .get_account(&ixs::config_pda())
        .expect("config exists");
    Pubkey::try_from(&account.data[8..40]).unwrap()
}

/// The open proposal's key, or `None` when no PendingAuthority account exists.
fn pending(ctx: &Ctx) -> Option<Pubkey> {
    let account = ctx.h.svm.get_account(&ixs::pending_authority_pda())?;
    if account.owner != ixs::program_id() {
        return None;
    }
    assert_eq!(account.data.len(), PENDING_AUTHORITY_SIZE);
    assert_eq!(&account.data[0..8], &ACC_PENDING_AUTHORITY[..]);
    let (_, bump) = Pubkey::find_program_address(&[b"pending_authority"], &ixs::program_id());
    assert_eq!(account.data[40], bump, "canonical bump stored");
    Some(Pubkey::try_from(&account.data[8..40]).unwrap())
}

fn funded(ctx: &mut Ctx) -> Keypair {
    let key = Keypair::new();
    ctx.h.airdrop(&key.pubkey(), 10 * SOL);
    key
}

fn pause(ctx: &mut Ctx, label: &str, signer: &Keypair) -> Result<(), u32> {
    use solana_sdk::instruction::InstructionError;
    use solana_sdk::transaction::TransactionError;
    let ix = ixs::update_config(&signer.pubkey(), None, Some(true), None, None);
    match ctx.h.run(label, &[ix], signer, &[]) {
        Ok(()) => Ok(()),
        Err(TransactionError::InstructionError(_, InstructionError::Custom(c))) => Err(c),
        Err(other) => panic!("[{label}] unexpected error {other:?}"),
    }
}

#[test]
fn propose_then_accept_hands_off_the_authority() {
    let mut ctx = Ctx::new();
    let old = ctx.authority.insecure_clone();
    let new = funded(&mut ctx);

    ctx.h.run_ok(
        "propose",
        &[ixs::propose_authority(&old.pubkey(), &new.pubkey())],
        &old,
        &[],
    );
    assert_eq!(pending(&ctx), Some(new.pubkey()));
    assert_eq!(
        config_authority(&ctx),
        old.pubkey(),
        "propose changes nothing"
    );
    let rent = ctx.balance(&ixs::pending_authority_pda());
    assert!(rent > 0);

    // The old authority still holds the role until the accept.
    assert_eq!(pause(&mut ctx, "old pauses before accept", &old), Ok(()));

    let before_accept = ctx.balance(&old.pubkey());
    ctx.h.run_ok(
        "accept",
        &[ixs::accept_authority(&old.pubkey(), &new.pubkey())],
        &new,
        &[],
    );
    assert_eq!(config_authority(&ctx), new.pubkey());
    assert_eq!(pending(&ctx), None, "proposal closed");
    assert_eq!(ctx.balance(&ixs::pending_authority_pda()), 0);
    assert_eq!(
        ctx.balance(&old.pubkey()),
        before_accept + rent,
        "rent back to the outgoing authority"
    );

    assert_eq!(pause(&mut ctx, "old after accept", &old), Err(UNAUTHORIZED));
    assert_eq!(pause(&mut ctx, "new after accept", &new), Ok(()));

    // The new authority can hand off again: the PDA is created a second time.
    let third = funded(&mut ctx);
    ctx.h.run_ok(
        "second propose",
        &[ixs::propose_authority(&new.pubkey(), &third.pubkey())],
        &new,
        &[],
    );
    ctx.h.run_ok(
        "second accept",
        &[ixs::accept_authority(&new.pubkey(), &third.pubkey())],
        &third,
        &[],
    );
    assert_eq!(config_authority(&ctx), third.pubkey());
}

#[test]
fn only_the_proposed_key_can_accept() {
    let mut ctx = Ctx::new();
    let old = ctx.authority.insecure_clone();
    let new = funded(&mut ctx);
    let mallory = funded(&mut ctx);

    ctx.h.run_ok(
        "propose",
        &[ixs::propose_authority(&old.pubkey(), &new.pubkey())],
        &old,
        &[],
    );

    // Another key signs the accept.
    ctx.h.run_expect_custom(
        "mallory accepts",
        &[ixs::accept_authority(&old.pubkey(), &mallory.pubkey())],
        &mallory,
        &[],
        UNAUTHORIZED,
    );
    // The current authority cannot accept for the proposed key.
    ctx.h.run_expect_custom(
        "old accepts",
        &[ixs::accept_authority(&old.pubkey(), &old.pubkey())],
        &old,
        &[],
        UNAUTHORIZED,
    );
    // The proposed key's account is passed but does not sign.
    let mut ix = ixs::accept_authority(&old.pubkey(), &new.pubkey());
    ix.accounts[3] = AccountMeta::new_readonly(new.pubkey(), false);
    ctx.h
        .run_expect_custom("unsigned accept", &[ix], &mallory, &[], ACCOUNT_NOT_SIGNER);
    // The rent destination must be the current authority.
    ctx.h.run_expect_custom(
        "rent to mallory",
        &[ixs::accept_authority(&mallory.pubkey(), &new.pubkey())],
        &new,
        &[],
        UNAUTHORIZED,
    );

    assert_eq!(config_authority(&ctx), old.pubkey());
    assert_eq!(pending(&ctx), Some(new.pubkey()), "proposal still open");
}

#[test]
fn only_the_authority_can_propose() {
    let mut ctx = Ctx::new();
    let mallory = funded(&mut ctx);
    ctx.h.run_expect_custom(
        "mallory proposes its own key",
        &[ixs::propose_authority(&mallory.pubkey(), &mallory.pubkey())],
        &mallory,
        &[],
        UNAUTHORIZED,
    );
    assert_eq!(pending(&ctx), None);
}

#[test]
fn a_new_proposal_replaces_the_pending_key() {
    let mut ctx = Ctx::new();
    let old = ctx.authority.insecure_clone();
    let typo = funded(&mut ctx);
    let intended = funded(&mut ctx);

    ctx.h.run_ok(
        "propose typo",
        &[ixs::propose_authority(&old.pubkey(), &typo.pubkey())],
        &old,
        &[],
    );
    let rent = ctx.balance(&ixs::pending_authority_pda());
    ctx.h.run_ok(
        "propose intended",
        &[ixs::propose_authority(&old.pubkey(), &intended.pubkey())],
        &old,
        &[],
    );
    assert_eq!(pending(&ctx), Some(intended.pubkey()));
    assert_eq!(
        ctx.balance(&ixs::pending_authority_pda()),
        rent,
        "replacing a proposal charges no new rent"
    );

    ctx.h.run_expect_custom(
        "replaced key accepts",
        &[ixs::accept_authority(&old.pubkey(), &typo.pubkey())],
        &typo,
        &[],
        UNAUTHORIZED,
    );
    ctx.h.run_ok(
        "intended accepts",
        &[ixs::accept_authority(&old.pubkey(), &intended.pubkey())],
        &intended,
        &[],
    );
    assert_eq!(config_authority(&ctx), intended.pubkey());
}

#[test]
fn proposing_the_current_authority_cancels() {
    let mut ctx = Ctx::new();
    let old = ctx.authority.insecure_clone();
    let new = funded(&mut ctx);

    ctx.h.run_ok(
        "propose",
        &[ixs::propose_authority(&old.pubkey(), &new.pubkey())],
        &old,
        &[],
    );
    ctx.h.run_ok(
        "propose self",
        &[ixs::propose_authority(&old.pubkey(), &old.pubkey())],
        &old,
        &[],
    );
    ctx.h.run_ok(
        "accept self",
        &[ixs::accept_authority(&old.pubkey(), &old.pubkey())],
        &old,
        &[],
    );
    assert_eq!(config_authority(&ctx), old.pubkey());
    assert_eq!(pending(&ctx), None, "proposal closed");
    ctx.h.run_expect_custom(
        "new accepts after cancel",
        &[ixs::accept_authority(&old.pubkey(), &new.pubkey())],
        &new,
        &[],
        ACCOUNT_NOT_INITIALIZED,
    );
}

#[test]
fn accept_without_a_proposal_fails() {
    let mut ctx = Ctx::new();
    let old = ctx.authority.insecure_clone();
    let new = funded(&mut ctx);
    ctx.h.run_expect_custom(
        "accept, nothing proposed",
        &[ixs::accept_authority(&old.pubkey(), &new.pubkey())],
        &new,
        &[],
        ACCOUNT_NOT_INITIALIZED,
    );
    assert_eq!(config_authority(&ctx), old.pubkey());
}

/// Lamports sent to the PDA address before the first proposal do not block
/// it: the create path tops up and allocates a pre-funded address.
#[test]
fn propose_succeeds_on_a_prefunded_address() {
    let mut ctx = Ctx::new();
    let old = ctx.authority.insecure_clone();
    let new = funded(&mut ctx);
    ctx.h.set_account(
        ixs::pending_authority_pda(),
        Account {
            lamports: 1_000,
            data: vec![],
            owner: ixs::system_program_id(),
            executable: false,
            rent_epoch: 0,
        },
    );
    ctx.h.run_ok(
        "propose on prefunded PDA",
        &[ixs::propose_authority(&old.pubkey(), &new.pubkey())],
        &old,
        &[],
    );
    assert_eq!(pending(&ctx), Some(new.pubkey()));
    ctx.h.run_ok(
        "accept",
        &[ixs::accept_authority(&old.pubkey(), &new.pubkey())],
        &new,
        &[],
    );
    assert_eq!(config_authority(&ctx), new.pubkey());
}

/// Account substitution: a program-owned PendingAuthority look-alike at a
/// non-canonical address, naming the attacker's key, fails the PDA check on
/// both instructions.
#[test]
fn a_forged_proposal_account_is_refused() {
    let mut ctx = Ctx::new();
    let old = ctx.authority.insecure_clone();
    let mallory = funded(&mut ctx);
    let forged = Pubkey::new_unique();
    let (_, bump) = Pubkey::find_program_address(&[b"pending_authority"], &ixs::program_id());
    let mut data = vec![0u8; PENDING_AUTHORITY_SIZE];
    data[0..8].copy_from_slice(&ACC_PENDING_AUTHORITY);
    data[8..40].copy_from_slice(mallory.pubkey().as_ref());
    data[40] = bump;
    ctx.h.set_account(
        forged,
        Account {
            lamports: 10_000_000,
            data,
            owner: ixs::program_id(),
            executable: false,
            rent_epoch: 0,
        },
    );

    let mut ix = ixs::accept_authority(&old.pubkey(), &mallory.pubkey());
    ix.accounts[1] = AccountMeta::new(forged, false);
    ctx.h.run_expect_custom(
        "accept with a forged proposal",
        &[ix],
        &mallory,
        &[],
        CONSTRAINT_SEEDS,
    );
    let mut ix = ixs::propose_authority(&old.pubkey(), &mallory.pubkey());
    ix.accounts[1] = AccountMeta::new(forged, false);
    ctx.h.run_expect_custom(
        "propose into a non-canonical address",
        &[ix],
        &old,
        &[],
        CONSTRAINT_SEEDS,
    );
    assert_eq!(config_authority(&ctx), old.pubkey());
}

#[test]
fn written_accounts_must_be_writable() {
    let mut ctx = Ctx::new();
    let old = ctx.authority.insecure_clone();
    let new = funded(&mut ctx);

    let mut ix = ixs::propose_authority(&old.pubkey(), &new.pubkey());
    ix.accounts[1] = AccountMeta::new_readonly(ixs::pending_authority_pda(), false);
    ctx.h
        .run_expect_custom("propose, read-only PDA", &[ix], &old, &[], CONSTRAINT_MUT);

    ctx.h.run_ok(
        "propose",
        &[ixs::propose_authority(&old.pubkey(), &new.pubkey())],
        &old,
        &[],
    );
    for (slot, label) in [
        (0, "accept, read-only config"),
        (1, "accept, read-only PDA"),
        (2, "accept, read-only rent account"),
    ] {
        let mut ix = ixs::accept_authority(&old.pubkey(), &new.pubkey());
        ix.accounts[slot] = AccountMeta::new_readonly(ix.accounts[slot].pubkey, false);
        ctx.h
            .run_expect_custom(label, &[ix], &new, &[], CONSTRAINT_MUT);
    }
    assert_eq!(config_authority(&ctx), old.pubkey());
    assert_eq!(pending(&ctx), Some(new.pubkey()));
}

#[test]
fn update_config_no_longer_changes_the_authority() {
    let mut ctx = Ctx::new();
    let old = ctx.authority.insecure_clone();
    let new = Keypair::new();
    let ix = ixs::update_config(&old.pubkey(), None, Some(true), Some(new.pubkey()), None);
    ctx.h.run_expect_custom(
        "update_config new_authority",
        &[ix],
        &old,
        &[],
        TWO_STEP_AUTHORITY_HANDOFF,
    );
    assert_eq!(config_authority(&ctx), old.pubkey());
    // The whole call fails, so the pause in the same args did not apply.
    let config = ctx.h.svm.get_account(&ixs::config_pda()).unwrap();
    assert_eq!(config.data[104], 0, "not paused");
}
