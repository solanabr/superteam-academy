//! Minter caps and the Course account length, end to end in LiteSVM:
//!
//! * `register_minter` and `update_minter` refuse a zero per-call or lifetime
//!   cap (6039);
//! * `initialize` gives the backend minter finite caps;
//! * `award_achievement` applies the minter's per-call cap to the XP reward;
//! * a Course account of any length other than the current layout's is refused;
//! * `create_course` refuses to advance a course nonce past `u32::MAX`.

use onchain_academy_differential::ixs::{self, CourseParams};
use onchain_academy_differential::scenario::{Ctx, SOL};
use solana_sdk::signature::Keypair;
use solana_sdk::signer::Signer;

const OVERFLOW: u32 = 6010;
const MINTER_AMOUNT_EXCEEDED: u32 = 6019;
const MINTER_CAP_REQUIRED: u32 = 6039;
const ACCOUNT_DID_NOT_DESERIALIZE: u32 = 3003;

const COURSE_SIZE: usize = 253;
/// Config: 105..109 is `course_nonce` (u32 LE).
const CONFIG_NONCE_OFFSET: usize = 105;
/// `initialize`'s backend minter caps (consts.rs).
const BACKEND_MINTER_MAX_XP_PER_CALL: u64 = 5_000;
const BACKEND_MINTER_MAX_TOTAL_XP: u64 = 10_000_000;

#[test]
fn zero_minter_caps_are_refused() {
    let mut ctx = Ctx::new();
    let authority = ctx.authority.insecure_clone();
    let minter = Keypair::new();

    for (per_call, total) in [(0, 10_000), (500, 0), (0, 0)] {
        let ix = ixs::register_minter(
            &authority.pubkey(),
            &authority.pubkey(),
            &minter.pubkey(),
            "streaks",
            per_call,
            total,
        );
        ctx.h.run_expect_custom(
            "register with a zero cap",
            &[ix],
            &authority,
            &[],
            MINTER_CAP_REQUIRED,
        );
    }

    let ix = ixs::register_minter(
        &authority.pubkey(),
        &authority.pubkey(),
        &minter.pubkey(),
        "streaks",
        500,
        10_000,
    );
    ctx.h.run_ok("register with caps", &[ix], &authority, &[]);

    for (per_call, total) in [(0, 200), (100, 0), (0, 0)] {
        let ix = ixs::update_minter(&authority.pubkey(), &minter.pubkey(), per_call, total);
        ctx.h.run_expect_custom(
            "update to a zero cap",
            &[ix],
            &authority,
            &[],
            MINTER_CAP_REQUIRED,
        );
    }
    let ix = ixs::update_minter(&authority.pubkey(), &minter.pubkey(), 100, 200);
    ctx.h.run_ok("update caps", &[ix], &authority, &[]);
}

#[test]
fn initialize_gives_the_backend_minter_finite_caps() {
    let ctx = Ctx::new();
    let role = ctx
        .h
        .svm
        .get_account(&ixs::minter_pda(&ctx.authority.pubkey()))
        .expect("backend minter role");
    // 8 discriminator | 32 minter | 4 + 7 label "backend" | 8 max_xp_per_call
    // | 8 total_xp_minted | 1 is_active | 8 created_at | 8 max_total_xp
    let label_len = u32::from_le_bytes(role.data[40..44].try_into().unwrap()) as usize;
    assert_eq!(&role.data[44..44 + label_len], b"backend");
    let o_per_call = 44 + label_len;
    let o_total = o_per_call + 8 + 8 + 1 + 8;
    let per_call = u64::from_le_bytes(role.data[o_per_call..o_per_call + 8].try_into().unwrap());
    let total = u64::from_le_bytes(role.data[o_total..o_total + 8].try_into().unwrap());
    assert_eq!(per_call, BACKEND_MINTER_MAX_XP_PER_CALL);
    assert_eq!(total, BACKEND_MINTER_MAX_TOTAL_XP);
}

#[test]
fn award_achievement_applies_the_minters_per_call_cap() {
    let mut ctx = Ctx::new();
    let authority = ctx.authority.insecure_clone();
    let minter = Keypair::new();
    ctx.h.airdrop(&minter.pubkey(), SOL);
    let ix = ixs::register_minter(
        &authority.pubkey(),
        &authority.pubkey(),
        &minter.pubkey(),
        "badges",
        10,
        1_000,
    );
    ctx.h
        .run_ok("register badges minter", &[ix], &authority, &[]);

    for (id, xp) in [("over", 25u32), ("at-cap", 10u32)] {
        let collection = Keypair::new();
        let ix = ixs::create_achievement_type(
            &authority.pubkey(),
            &authority.pubkey(),
            &collection.pubkey(),
            id,
            "Badge",
            "https://arweave.net/badge",
            0,
            xp,
        );
        ctx.h
            .run_ok("create achievement", &[ix], &authority, &[&collection]);
        let recipient = ctx.new_learner();
        let asset = Keypair::new();
        let ix = ixs::award_achievement(
            id,
            &asset.pubkey(),
            &collection.pubkey(),
            &recipient.pubkey(),
            &ctx.xp_mint,
            &authority.pubkey(),
            &minter.pubkey(),
            &authority.pubkey(),
        );
        if xp > 10 {
            ctx.h.run_expect_custom(
                "award over the per-call cap",
                &[ix],
                &authority,
                &[&asset, &minter],
                MINTER_AMOUNT_EXCEEDED,
            );
            assert_eq!(ctx.xp_balance(&recipient.pubkey()), 0);
        } else {
            ctx.h.run_ok(
                "award at the per-call cap",
                &[ix],
                &authority,
                &[&asset, &minter],
            );
            assert_eq!(ctx.xp_balance(&recipient.pubkey()), 10);
        }
    }
}

#[test]
fn a_course_account_of_another_length_is_refused() {
    let mut ctx = Ctx::new();
    let authority = ctx.authority.insecure_clone();
    ctx.create_course(&CourseParams::simple("len", authority.pubkey(), 2));
    let pda = ixs::course_pda("len");
    let original = ctx.h.svm.get_account(&pda).expect("course");
    assert_eq!(original.data.len(), COURSE_SIZE);

    let deactivate = || {
        ixs::update_course(
            &authority.pubkey(),
            "len",
            None,
            Some(false),
            None,
            None,
            None,
            None,
        )
    };
    for len in [COURSE_SIZE - 1, COURSE_SIZE + 1] {
        let mut account = original.clone();
        account.data.resize(len, 0);
        ctx.h.set_account(pda, account);
        ctx.h.run_expect_custom(
            "course of another length",
            &[deactivate()],
            &authority,
            &[],
            ACCOUNT_DID_NOT_DESERIALIZE,
        );
    }
    ctx.h.set_account(pda, original);
    ctx.h.run_ok(
        "course of the current length",
        &[deactivate()],
        &authority,
        &[],
    );
}

#[test]
fn the_course_nonce_does_not_pass_u32_max() {
    let mut ctx = Ctx::new();
    let authority = ctx.authority.insecure_clone();
    let config = ixs::config_pda();
    let mut account = ctx.h.svm.get_account(&config).expect("config");
    account.data[CONFIG_NONCE_OFFSET..CONFIG_NONCE_OFFSET + 4]
        .copy_from_slice(&u32::MAX.to_le_bytes());
    ctx.h.set_account(config, account);

    let ix = ixs::create_course(
        &authority.pubkey(),
        &CourseParams::simple("last", authority.pubkey(), 2),
    );
    ctx.h
        .run_expect_custom("nonce at u32::MAX", &[ix], &authority, &[], OVERFLOW);
    let after = ctx.h.svm.get_account(&config).expect("config");
    assert_eq!(
        &after.data[CONFIG_NONCE_OFFSET..CONFIG_NONCE_OFFSET + 4],
        &u32::MAX.to_le_bytes()
    );
}
