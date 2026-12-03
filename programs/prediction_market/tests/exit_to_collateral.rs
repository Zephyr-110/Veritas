//! LiteSVM integration tests for `exit_to_collateral`.
mod harness;

use fixed::types::I80F48;
use harness::*;
use prediction_market::math::{
    apply_accrual, compute_accrual, compute_swap_output, l_effective, SwapSide,
};
use prediction_market::state::MarketOutcome;
use solana_signer::Signer;

const START: i64 = 1_700_000_000;
const DAY: i64 = 86_400;
const LIFE: i64 = 7 * DAY;
const SEED: u64 = 10_000_000;

/// Off-chain solver mirroring frontend `quoteExitToCollateral`: finds optimal `swap_amount`
/// such that `swap_out(swap_amount) ≈ amount_in - swap_amount`.
fn solve_exit_swap_amount(
    env: &Env,
    keys: &MarketKeys,
    amount_in: u64,
    token_type: MarketOutcome,
) -> (u64, u64) {
    let mut market = env.read_market(keys);
    let accrual = compute_accrual(&market, env.clock).unwrap();
    apply_accrual(&mut market, &accrual);
    let fee_bps = market.current_fee_bps(env.clock).unwrap();
    let fee = I80F48::from_num(fee_bps);
    let den = I80F48::from_num(10_000);
    let l_eff = l_effective(market.l_zero_fixed(), market.end_ts - env.clock).unwrap();
    let (side_in, side_out) = match token_type {
        MarketOutcome::Yes => (SwapSide::No, SwapSide::Yes),
        MarketOutcome::No => (SwapSide::Yes, SwapSide::No),
    };

    let eval_out = |swap_amt: u64| -> u64 {
        let amt = I80F48::from_num(swap_amt);
        let in_fee = amt.checked_mul(fee).unwrap().checked_div(den).unwrap();
        let net_in = amt.checked_sub(in_fee).unwrap();
        let res = compute_swap_output(
            market.reserve_yes_fixed(),
            market.reserve_no_fixed(),
            l_eff,
            net_in,
            side_in,
            side_out,
        )
        .unwrap();
        let out_fee = res.output.checked_mul(fee).unwrap().checked_div(den).unwrap();
        res.output.checked_sub(out_fee).unwrap().to_num::<u64>()
    };

    let mut lo = 1u64;
    let mut hi = amount_in - 1;
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let out = eval_out(mid);
        let kept = amount_in - mid;
        if out < kept {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    let best_s = lo.min(amount_in - 1).max(1);
    let best_m = (amount_in - best_s).min(eval_out(best_s));
    if best_s > 1 {
        let alt_s = best_s - 1;
        let alt_m = (amount_in - alt_s).min(eval_out(alt_s));
        if alt_m > best_m {
            return (alt_s, alt_m);
        }
    }
    (best_s, best_m)
}

#[test]
fn exit_yes_and_no_happy_path_with_accrual_and_init_if_needed() {
    let mut env = Env::new(START);
    let keys = env.create_market(SEED, LIFE, true);

    // 1. Trader bets YES, time advances (accrual runs), then exits YES -> collateral (`token_type = No`)
    let alice = env.fund_user(2_000_000);
    env.bet(&keys, &alice, 1_000_000, MarketOutcome::Yes);
    env.ledger(&keys, "after_bet_yes").assert_tight(2.5);

    env.warp(START + 2 * DAY);
    let alice_yes = env.token_amount(ata(alice.pk(), keys.yes_mint));
    let alice_coll_before = env.token_amount(ata(alice.pk(), env.mint));
    let m_before = env.read_market(&keys);
    let (swap_yes, est_out_yes) =
        solve_exit_swap_amount(&env, &keys, alice_yes, MarketOutcome::No);

    env.exit_to_collateral(&keys, &alice, alice_yes, swap_yes, MarketOutcome::No);
    println!("exit_to_collateral (YES->USDC) cu={}", env.last_cu);
    assert!(
        env.last_cu < 400_000,
        "exit_to_collateral CU {} exceeds 400k ceiling",
        env.last_cu
    );

    let alice_coll_after = env.token_amount(ata(alice.pk(), env.mint));
    let alice_yes_after = env.token_amount(ata(alice.pk(), keys.yes_mint));
    let received_yes = alice_coll_after - alice_coll_before;
    assert_eq!(received_yes, est_out_yes);
    assert!(received_yes < 1_000_000, "round-trip must strictly lose fees");
    assert!(alice_yes_after <= 2, "dust in user ATA should be <= 2 atoms, got {alice_yes_after}");

    // Fee accumulators must both increase (accrual + two-leg swap fee)
    let m_after_yes = env.read_market(&keys);
    assert!(m_after_yes.cum_yes_per_share > m_before.cum_yes_per_share);
    assert!(m_after_yes.cum_no_per_share > m_before.cum_no_per_share);
    env.ledger(&keys, "after_exit_yes").assert_tight(2.5);

    // 2. Second trader bets NO, advances near expiry (higher dynamic fee), exits NO (`token_type = Yes`)
    let bob = env.fund_user(2_000_000);
    env.bet(&keys, &bob, 800_000, MarketOutcome::No);
    env.warp(START + 6 * DAY);

    let bob_no = env.token_amount(ata(bob.pk(), keys.no_mint));
    let bob_coll_before = env.token_amount(ata(bob.pk(), env.mint));
    let (swap_no, est_out_no) = solve_exit_swap_amount(&env, &keys, bob_no, MarketOutcome::Yes);

    env.exit_to_collateral(&keys, &bob, bob_no, swap_no, MarketOutcome::Yes);
    println!("exit_to_collateral (NO->USDC) cu={}", env.last_cu);
    assert!(
        env.last_cu < 400_000,
        "exit_to_collateral CU {} exceeds 400k ceiling",
        env.last_cu
    );

    let received_no = env.token_amount(ata(bob.pk(), env.mint)) - bob_coll_before;
    assert_eq!(received_no, est_out_no);
    assert!(received_no < 800_000, "round-trip must strictly lose fees");
    env.ledger(&keys, "after_exit_no").assert_tight(2.5);

    // 3. Fresh wallet receives YES tokens without ever having collateral_ata or no_token_ata;
    //    `exit_to_collateral` creates collateral_ata via init_if_needed and succeeds with single token_ata.
    let carol = env.fund_user(500_000);
    env.bet(&keys, &carol, 300_000, MarketOutcome::Yes);
    let dave = Actor::new(); // has SOL for fees/rent, NO collateral ATA, NO no_token_ata
    env.svm.airdrop(&dave.kp.pubkey(), 10_000_000_000).unwrap();
    env.ensure_ata(dave.pk(), keys.yes_mint);
    let transfer_amt = env.token_amount(ata(carol.pk(), keys.yes_mint));
    let xfer = spl_token_interface::instruction::transfer_checked(
        &TOKEN_PROGRAM,
        &ata(carol.pk(), keys.yes_mint),
        &keys.yes_mint,
        &ata(dave.pk(), keys.yes_mint),
        &carol.pk(),
        &[],
        transfer_amt,
        6,
    )
    .unwrap();
    env.send(&[xfer], &[&carol.kp]);
    assert!(env.svm.get_account(&addr(ata(dave.pk(), env.mint))).is_none());
    assert!(env
        .svm
        .get_account(&addr(ata(dave.pk(), keys.no_mint)))
        .is_none());

    let (swap_dave, est_dave) =
        solve_exit_swap_amount(&env, &keys, transfer_amt, MarketOutcome::No);
    env.exit_to_collateral(&keys, &dave, transfer_amt, swap_dave, MarketOutcome::No);
    assert_eq!(env.token_amount(ata(dave.pk(), env.mint)), est_dave);
    assert!(
        env.svm
            .get_account(&addr(ata(dave.pk(), keys.no_mint)))
            .is_none(),
        "opposite-side ATA must never be required or created"
    );
    env.ledger(&keys, "after_fresh_wallet_exit").assert_tight(2.5);
}

#[test]
fn exit_matches_manual_swap_plus_merge_bit_for_bit() {
    let mut env_a = Env::new(START);
    let keys_a = env_a.create_market(SEED, LIFE, true);
    let user_a = env_a.fund_user(2_000_000);
    env_a.bet(&keys_a, &user_a, 1_000_000, MarketOutcome::Yes);

    let mut env_b = Env::new(START);
    let keys_b = env_b.create_market(SEED, LIFE, true);
    let user_b = env_b.fund_user(2_000_000);
    env_b.bet(&keys_b, &user_b, 1_000_000, MarketOutcome::Yes);

    env_a.warp(START + DAY);
    env_b.warp(START + DAY);

    let yes_a = env_a.token_amount(ata(user_a.pk(), keys_a.yes_mint));
    let yes_b = env_b.token_amount(ata(user_b.pk(), keys_b.yes_mint));
    assert_eq!(yes_a, yes_b);

    let (swap_amt, est_out) = solve_exit_swap_amount(&env_a, &keys_a, yes_a, MarketOutcome::No);
    let coll_before_a = env_a.token_amount(ata(user_a.pk(), env_a.mint));
    let coll_before_b = env_b.token_amount(ata(user_b.pk(), env_b.mint));

    // Market A: single atomic `exit_to_collateral`
    env_a.exit_to_collateral(&keys_a, &user_a, yes_a, swap_amt, MarketOutcome::No);

    // Market B: manual `swap` + `merge_token`
    env_b.swap(&keys_b, &user_b, swap_amt, MarketOutcome::No);
    let merge_b = env_b
        .token_amount(ata(user_b.pk(), keys_b.yes_mint))
        .min(env_b.token_amount(ata(user_b.pk(), keys_b.no_mint)));
    env_b.merge(&keys_b, &user_b, merge_b);

    let out_a = env_a.token_amount(ata(user_a.pk(), env_a.mint)) - coll_before_a;
    let out_b = env_b.token_amount(ata(user_b.pk(), env_b.mint)) - coll_before_b;
    assert_eq!(out_a, est_out);
    assert_eq!(out_a, out_b, "exit_to_collateral must pay exact same collateral as swap + merge");

    let ma = env_a.read_market(&keys_a);
    let mb = env_b.read_market(&keys_b);
    assert_eq!(ma.reserve_yes, mb.reserve_yes);
    assert_eq!(ma.reserve_no, mb.reserve_no);
    assert_eq!(ma.cum_yes_per_share, mb.cum_yes_per_share);
    assert_eq!(ma.cum_no_per_share, mb.cum_no_per_share);
    env_a.ledger(&keys_a, "atomic_exit").assert_tight(2.5);
    env_b.ledger(&keys_b, "manual_swap_merge").assert_tight(2.5);
}

#[test]
fn exit_dust_in_user_ata_and_pool_never_insolvent_and_swept_by_burn_account() {
    let mut env = Env::new(START);
    let keys = env.create_market(SEED, LIFE, true);

    let trader = env.fund_user(4_000_000);
    env.bet(&keys, &trader, 2_000_000, MarketOutcome::Yes);
    let total_yes = env.token_amount(ata(trader.pk(), keys.yes_mint));
    let half = total_yes / 2;

    // 1. Under-swap (`swap_out < kept`): leftover YES remains in user's ATA, zero pool deficit
    let (opt_s1, _) = solve_exit_swap_amount(&env, &keys, half, MarketOutcome::No);
    let under_s = (opt_s1 * 90) / 100;
    let yes_before = env.token_amount(ata(trader.pk(), keys.yes_mint));
    env.exit_to_collateral(&keys, &trader, half, under_s, MarketOutcome::No);
    let yes_spent = yes_before - env.token_amount(ata(trader.pk(), keys.yes_mint));
    assert!(yes_spent < half, "under-swap must leave unmerged YES dust in user ATA");
    let l1 = env.ledger(&keys, "under_swap");
    l1.assert_backing();
    assert!(l1.deficit_yes <= 1.0 && l1.deficit_no <= 1.0);

    // 2. Over-swap (`swap_out > kept`): excess NO is credited directly to LP `cum_no_per_share`,
    //    keeping pool drift tightly in [0, 1) with zero off-book surplus and zero deficit.
    let rem_yes = env.token_amount(ata(trader.pk(), keys.yes_mint));
    let (opt_s2, _) = solve_exit_swap_amount(&env, &keys, rem_yes, MarketOutcome::No);
    let over_s = ((opt_s2 * 115) / 100).min(rem_yes - 1);
    let pending_no_before = l1.pending_no;
    env.exit_to_collateral(&keys, &trader, rem_yes, over_s, MarketOutcome::No);
    assert_eq!(
        env.token_amount(ata(trader.pk(), keys.yes_mint)),
        0,
        "over-swap burns all kept YES"
    );
    let l2 = env.ledger(&keys, "over_swap");
    l2.assert_tight(2.5);
    assert_eq!(l2.deficit_yes, 0.0);
    assert_eq!(l2.deficit_no, 0.0);
    assert!(
        l2.pending_no - pending_no_before > 100_000.0,
        "expected excess NO to accrue directly into LP pending_no, got delta={}",
        l2.pending_no - pending_no_before
    );

    // 3. Settle with NO winning: LP withdraws and directly claims the credited excess NO
    env.warp(keys.expiry as i64 + 2);
    env.queue_ocr2_reports(keys.threshold - 1, keys.expiry as i64 + 1, keys.expiry as i64 - 1);
    env.resolve(&keys);

    // House withdraws 100% of LP shares (including the credited excess NO) and redeems all winning NO
    let house = env.house_actor();
    env.withdraw(&keys, &house, u64::MAX);
    let house_no = env.token_amount(ata(house.pk(), keys.no_mint));
    if house_no > 0 {
        env.redeem(&keys, &house, keys.no_mint, house_no);
    }

    // Only sub-2-atom integer rounding dust remains in pool/vault before burn_account
    let vault_before_burn = env.token_amount(keys.vault);
    let no_pool_before_burn = env.token_amount(keys.no_pool);
    assert!(
        no_pool_before_burn <= 3,
        "after LP claims credited excess, only tiny rounding dust should remain in no_pool, got {no_pool_before_burn}"
    );
    assert_eq!(vault_before_burn, no_pool_before_burn);

    // After CLAIM_WINDOW, burn_account sweeps any remaining rounding dust to house and closes cleanly
    let m = env.read_market(&keys);
    env.warp((m.finish_ts + prediction_market::CLAIM_WINDOW + 1) as i64);
    let house_coll_before = env.token_amount(ata(house.pk(), env.mint));
    env.burn_account(&keys, &house);
    let house_coll_after = env.token_amount(ata(house.pk(), env.mint));
    assert_eq!(
        house_coll_after - house_coll_before,
        vault_before_burn,
        "house must sweep 100% of remaining vault dust"
    );
    assert!(env.svm.get_account(&addr(keys.no_pool)).is_none());
    assert!(env.svm.get_account(&addr(keys.yes_pool)).is_none());
    assert!(env.svm.get_account(&addr(keys.vault)).is_none());
    assert!(env.svm.get_account(&addr(keys.market)).is_none());
}

#[test]
fn exit_rejects_invalid_inputs_wrong_mint_slippage_and_closed_market() {
    let mut env = Env::new(START);
    let keys = env.create_market(SEED, LIFE, true);
    let trader = env.fund_user(2_000_000);
    env.bet(&keys, &trader, 500_000, MarketOutcome::Yes);
    let yes_bal = env.token_amount(ata(trader.pk(), keys.yes_mint));
    let (opt_s, est_out) = solve_exit_swap_amount(&env, &keys, yes_bal, MarketOutcome::No);

    // 1. Reversed token_type (passing Yes with yes_mint ATA) -> InvalidMint
    assert_logs_contain(
        env.exit_to_collateral_raw_accounts(
            &keys,
            &trader,
            ata(trader.pk(), env.mint),
            keys.vault,
            ata(trader.pk(), keys.yes_mint),
            yes_bal,
            opt_s,
            MarketOutcome::Yes,
            1,
        ),
        "InvalidMint",
    );

    // 2. Invalid amounts: amount_in == 0, swap_amount == 0, swap_amount >= amount_in -> InvalidAmount
    for (amt, sw) in [(0, 0), (yes_bal, 0), (yes_bal, yes_bal), (yes_bal, yes_bal + 1)] {
        assert_logs_contain(
            env.exit_to_collateral_raw(&keys, &trader, amt, sw, MarketOutcome::No, 1),
            "InvalidAmount",
        );
    }

    // 3. Insufficient balance -> InsufficientBalance
    assert_logs_contain(
        env.exit_to_collateral_raw(&keys, &trader, yes_bal + 1, opt_s, MarketOutcome::No, 1),
        "InsufficientBalance",
    );

    // 4. Slippage exceeded -> SlippageExceeded
    assert_logs_contain(
        env.exit_to_collateral_raw(&keys, &trader, yes_bal, opt_s, MarketOutcome::No, est_out + 1),
        "SlippageExceeded",
    );

    // 5. Expired market -> MarketExpired
    env.warp(keys.expiry as i64);
    assert_logs_contain(
        env.exit_to_collateral_raw(&keys, &trader, yes_bal, opt_s, MarketOutcome::No, 1),
        "MarketExpired",
    );

    // 6. Resolved market -> MarketNotOpen
    env.warp(keys.expiry as i64 + 2);
    env.queue_ocr2_reports(keys.threshold + 1, keys.expiry as i64 + 1, keys.expiry as i64 - 1);
    env.resolve(&keys);
    assert_logs_contain(
        env.exit_to_collateral_raw(&keys, &trader, yes_bal, opt_s, MarketOutcome::No, 1),
        "MarketNotOpen",
    );
}
