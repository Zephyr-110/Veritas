//! Compute Unit (CU) profiling for `user_bet_on` and `swap` with `compute_accrual` breakdown.
//!
//! Measurement method (zero modification to production program):
//! - Executes the untouched production binary `target/deploy/prediction_market.so` in LiteSVM.
//! - Uses identical deterministic pubkeys and `market_id` across all scenarios so every PDA
//!   canonical bump (`market`, `vault`, `yes_mint`, `no_mint`, `yes_pool`, `no_pool`, ATAs)
//!   stays constant across states — zero PDA-bump jitter when comparing states.
//! - For each state and instruction, clones the exact pre-transaction LiteSVM state into two
//!   instances:
//!   * Run A (`dt > 0`): untouched `Market` (`last_accrual_ts < now`), executing the full
//!     `compute_accrual(market, now)` + `apply_accrual` path.
//!   * Run B (`dt == 0`): identical state except `Market` is pre-updated off-chain with the
//!     exact same `compute_accrual` + `apply_accrual` (`last_accrual_ts == now`), so on-chain
//!     `compute_accrual` takes the `dt <= 0` early-return no-op branch.
//! - Verifies bit-for-bit equality of post-tx `Market` bytes, user & pool token balances, and
//!   all non-CU program logs between Run A and Run B, proving both runs take the exact same
//!   post-accrual execution path.
//! - Extracts exact instruction CU from `Program <ID> consumed <N> of <M> compute units`
//!   (excluding the fixed 356 CU transaction wrapper overhead from `ComputeBudgetInstruction`s
//!   and loader accounting) and records tx-level `meta.compute_units_consumed`.
//! - `accrual_cu = ix_cu(A) - ix_cu(B)` isolates `(compute_accrual + apply_accrual)` minus the
//!   tiny `dt <= 0` no-op guard (~tens of CU).

mod harness;

use std::path::PathBuf;

use anchor_lang::prelude::Pubkey;
use anchor_lang::{AccountDeserialize, AccountSerialize, InstructionData};
use fixed::types::I80F48;
use harness::*;
use litesvm::types::TransactionMetadata;
use litesvm::LiteSVM;
use prediction_market::instructions::{CreateMarketParams, SwapParams, UserBetOnParams};
use prediction_market::math::{
    apply_accrual, compute_accrual, l_effective, price_from_reserves, reserves_from_price,
};
use prediction_market::state::MarketOutcome;
use prediction_market::Market;
use solana_account::ReadableAccount;
use solana_address::Address;
use solana_clock::Clock;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_program_pack::Pack;
use solana_signer::Signer;
use solana_transaction::Transaction;
use spl_associated_token_account_interface::instruction::create_associated_token_account_idempotent;
use spl_token_interface::state::Account as TokenAccount;

const START: i64 = 1_700_000_000;
const DAY: i64 = 86_400;
const WEEK: i64 = 7 * DAY;
const SEED_100: u64 = 100_000_000; // 100 USDT (6 decimals)
const FIXED_MARKET_ID: [u8; 16] = [
    0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x01,
];
const SYSVAR_OWNER: Address = Address::from_str_const("Sysvar1111111111111111111111111111111111111");

fn deployed_so_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/deploy/prediction_market.so")
        .canonicalize()
        .expect("target/deploy/prediction_market.so must exist")
}

/// Deterministic keypair derived from a single seed byte (repeatable across runs & scenarios).
fn det_keypair(tag: u8) -> Keypair {
    let mut seed = [0u8; 32];
    for (i, b) in seed.iter_mut().enumerate() {
        *b = tag.wrapping_mul(31).wrapping_add(i as u8);
    }
    Keypair::new_from_array(seed)
}

fn copy_keypair(kp: &Keypair) -> Keypair {
    Keypair::try_from(&kp.to_bytes()[..]).expect("copy keypair")
}

fn clone_svm_raw(src: &LiteSVM) -> LiteSVM {
    let mut dst = LiteSVM::new();
    dst.add_program_from_file(addr(PROGRAM_ID), deployed_so_path())
        .expect("load program so");
    for (pk, acc) in &src.accounts_db().inner {
        if acc.executable() || *acc.owner() == SYSVAR_OWNER {
            continue;
        }
        dst.set_account(*pk, acc.clone().into())
            .expect("copy account");
    }
    let clock = src.get_sysvar::<Clock>();
    dst.set_sysvar(&clock);
    dst.expire_blockhash();
    dst
}

fn set_clock_on(svm: &mut LiteSVM, ts: i64) {
    let mut clock = svm.get_sysvar::<Clock>();
    clock.unix_timestamp = ts;
    svm.set_sysvar(&clock);
    svm.expire_blockhash();
}

fn read_market_from(svm: &LiteSVM, keys: &MarketKeys) -> Market {
    let acc = svm.get_account(&addr(keys.market)).expect("market account");
    let mut data: &[u8] = &acc.data;
    Market::try_deserialize(&mut data).expect("deserialize market")
}

fn token_amount_from(svm: &LiteSVM, pk: Pubkey) -> u64 {
    match svm.get_account(&addr(pk)) {
        Some(acc) if acc.data.len() >= TokenAccount::LEN => TokenAccount::unpack(&acc.data)
            .map(|a| a.amount)
            .unwrap_or(0),
        _ => 0,
    }
}

fn pre_apply_accrual(svm: &mut LiteSVM, keys: &MarketKeys, now: i64) {
    let mut acc = svm.get_account(&addr(keys.market)).expect("market account");
    let mut data_slice: &[u8] = &acc.data;
    let mut market = Market::try_deserialize(&mut data_slice).expect("deserialize market");

    let accrual = compute_accrual(&market, now).expect("host compute_accrual");
    assert!(
        !accrual.is_noop,
        "Run A must have dt > 0 (non-noop accrual), got last_accrual_ts={} now={} end_ts={}",
        market.last_accrual_ts, now, market.end_ts
    );
    apply_accrual(&mut market, &accrual);

    let mut new_data = vec![0u8; acc.data.len()];
    {
        let mut cursor = std::io::Cursor::new(new_data.as_mut_slice());
        market
            .try_serialize(&mut cursor)
            .expect("serialize market");
    }
    acc.data = new_data;
    svm.set_account(addr(keys.market), acc)
        .expect("write pre-accrued market");
}

fn send_on_svm(
    svm: &mut LiteSVM,
    payer: &Keypair,
    extra: &[&Keypair],
    ixs: &[Instruction],
) -> TransactionMetadata {
    let mut all = vec![
        ComputeBudgetInstruction::set_compute_unit_limit(1_400_000),
        ComputeBudgetInstruction::request_heap_frame(256 * 1024),
    ];
    all.extend_from_slice(ixs);
    let payer_pk = payer.pubkey();
    let blockhash = svm.latest_blockhash();
    let msg = Message::new(&all, Some(&payer_pk));
    let mut kps: Vec<&Keypair> = vec![payer];
    for kp in extra {
        if kp.pubkey() != payer_pk {
            kps.push(*kp);
        }
    }
    let tx = Transaction::new(&kps, msg, blockhash);
    let meta = svm
        .send_transaction(tx)
        .unwrap_or_else(|e| panic!("tx failed: {:?}\n{}", e.err, e.meta.logs.join("\n")));
    svm.expire_blockhash();
    meta
}

fn parse_program_cu(meta: &TransactionMetadata) -> u64 {
    let prefix = format!("Program {} consumed ", PROGRAM_ID);
    let mut found = Vec::new();
    for line in &meta.logs {
        if let Some(rest) = line.strip_prefix(&prefix) {
            if let Some(num_str) = rest.split_whitespace().next() {
                if let Ok(n) = num_str.parse::<u64>() {
                    found.push(n);
                }
            }
        }
    }
    assert_eq!(
        found.len(),
        1,
        "expected exactly 1 program CU log line, got {:?}\nlogs:\n{}",
        found,
        meta.logs.join("\n")
    );
    found[0]
}

fn non_cu_logs(meta: &TransactionMetadata) -> Vec<String> {
    meta.logs
        .iter()
        .filter(|l| !l.contains(" compute units"))
        .cloned()
        .collect()
}

fn build_create_market_ix(
    payer: Pubkey,
    mint: Pubkey,
    keys: &MarketKeys,
    seed: u64,
    expiry: u64,
) -> Instruction {
    let state = prediction_market::ALLOWED_FEEDS[0].state;
    let param = CreateMarketParams {
        expiry,
        market_id: keys.id,
        prediction: [b'v'; 64],
        collateral_amount: seed,
        threshold: keys.threshold,
        settle_above: true,
    };
    Instruction {
        program_id: addr(PROGRAM_ID),
        accounts: vec![
            meta(payer, true, true),
            meta(keys.market, true, false),
            meta(state, false, false),
            meta(keys.snapshot, true, false),
            meta(keys.lp_position(payer), true, false),
            meta(mint, false, false),
            meta(keys.yes_mint, true, false),
            meta(keys.no_mint, true, false),
            meta(keys.vault, true, false),
            meta(ata(payer, mint), true, false),
            meta(keys.yes_pool, true, false),
            meta(keys.no_pool, true, false),
            meta(CLOCK_ID, false, false),
            meta(ATA_PROGRAM, false, false),
            meta(TOKEN_PROGRAM, false, false),
            meta(SYSTEM_PROGRAM, false, false),
        ],
        data: prediction_market::instruction::CreateMarket { param }.data(),
    }
}

fn build_bet_ix(
    mint: Pubkey,
    keys: &MarketKeys,
    user: Pubkey,
    amount: u64,
    side: MarketOutcome,
) -> Instruction {
    Instruction {
        program_id: addr(PROGRAM_ID),
        accounts: vec![
            meta(user, true, true),
            meta(keys.market, true, false),
            meta(ata(user, mint), true, false),
            meta(mint, false, false),
            meta(keys.vault, true, false),
            meta(keys.yes_mint, true, false),
            meta(keys.no_mint, true, false),
            meta(ata(user, keys.yes_mint), true, false),
            meta(ata(user, keys.no_mint), true, false),
            meta(keys.yes_pool, true, false),
            meta(keys.no_pool, true, false),
            meta(CLOCK_ID, false, false),
            meta(ATA_PROGRAM, false, false),
            meta(TOKEN_PROGRAM, false, false),
            meta(SYSTEM_PROGRAM, false, false),
        ],
        data: prediction_market::instruction::UserBetOn {
            param: UserBetOnParams {
                min_out: 1,
                collateral_amount: amount,
                token_type: side,
            },
        }
        .data(),
    }
}

fn build_swap_ix(
    keys: &MarketKeys,
    user: Pubkey,
    amount_in: u64,
    side: MarketOutcome,
) -> Instruction {
    Instruction {
        program_id: addr(PROGRAM_ID),
        accounts: vec![
            meta(user, true, true),
            meta(keys.market, true, false),
            meta(keys.yes_mint, false, false),
            meta(keys.no_mint, false, false),
            meta(ata(user, keys.yes_mint), true, false),
            meta(ata(user, keys.no_mint), true, false),
            meta(keys.yes_pool, true, false),
            meta(keys.no_pool, true, false),
            meta(CLOCK_ID, false, false),
            meta(TOKEN_PROGRAM, false, false),
        ],
        data: prediction_market::instruction::Swap {
            param: SwapParams {
                min_out: 1,
                amount_in,
                token_type: side,
            },
        }
        .data(),
    }
}

/// Shared base template with fixed keypairs & mint so every scenario has IDENTICAL PDA bumps.
struct BaseTemplate {
    svm: LiteSVM,
    payer: Keypair,
    mint: Pubkey,
    trader_warm: Keypair,
    trader_cold: Keypair,
    pusher: Keypair,
}

impl BaseTemplate {
    fn new() -> Self {
        let mut env = Env::new(START);
        env.ensure_feeds();
        // Fund payer generously for any seed size
        env.mint_to(env.house_pk(), 5_000_000_000);

        let trader_warm = det_keypair(1);
        let trader_cold = det_keypair(2);
        let pusher = det_keypair(3);

        for (kp, coll) in [
            (&trader_warm, 500_000_000u64),
            (&trader_cold, 500_000_000u64),
            (&pusher, 10_000_000_000u64),
        ] {
            env.svm.airdrop(&kp.pubkey(), 1_000_000_000_000).unwrap();
            let pk = Pubkey::new_from_array(kp.pubkey().to_bytes());
            env.mint_to(pk, coll);
        }

        let payer = copy_keypair(&env.payer.kp);
        let mint = env.mint;
        Self {
            svm: env.svm,
            payer,
            mint,
            trader_warm,
            trader_cold,
            pusher,
        }
    }

    fn pk(kp: &Keypair) -> Pubkey {
        Pubkey::new_from_array(kp.pubkey().to_bytes())
    }
}

struct PreparedScenario {
    svm: LiteSVM,
    keys: MarketKeys,
    now: i64,
}

fn current_price_at(svm: &LiteSVM, keys: &MarketKeys, now: i64) -> f64 {
    let mut m = read_market_from(svm, keys);
    let acc = compute_accrual(&m, now).unwrap();
    apply_accrual(&mut m, &acc);
    let l_eff = l_effective(m.l_zero_fixed(), m.end_ts - now).unwrap();
    price_from_reserves(m.reserve_yes_fixed(), m.reserve_no_fixed(), l_eff)
        .unwrap()
        .to_num()
}

/// Push YES price from current price toward `target_price` at `ts` using real `user_bet_on` txs.
fn push_price_to(
    svm: &mut LiteSVM,
    base: &BaseTemplate,
    keys: &MarketKeys,
    ts: i64,
    target_price: f64,
) {
    let pusher_pk = BaseTemplate::pk(&base.pusher);
    for _ in 0..50 {
        // Compute post-accrual reserves at `ts` so dy_needed is on the current L_eff curve!
        let mut m = read_market_from(svm, keys);
        let acc = compute_accrual(&m, ts).unwrap();
        apply_accrual(&mut m, &acc);
        let t_rem = m.end_ts - ts;
        let l_eff = l_effective(m.l_zero_fixed(), t_rem).unwrap();
        let p_cur: f64 = price_from_reserves(m.reserve_yes_fixed(), m.reserve_no_fixed(), l_eff)
            .unwrap()
            .to_num();

        let err = target_price - p_cur;
        if err.abs() < 0.0005 {
            break;
        }
        let (x_tgt, y_tgt) =
            reserves_from_price(I80F48::from_num(target_price), l_eff).unwrap();
        let (side, delta) = if err > 0.0 {
            let dy: f64 = (y_tgt - m.reserve_no_fixed()).to_num();
            (MarketOutcome::Yes, dy)
        } else {
            let dx: f64 = (x_tgt - m.reserve_yes_fixed()).to_num();
            (MarketOutcome::No, dx)
        };
        if delta <= 50.0 {
            break;
        }
        let step = (delta * 0.90).max(500.0) as u64;
        let ix = build_bet_ix(base.mint, keys, pusher_pk, step, side);
        send_on_svm(svm, &base.payer, &[&base.pusher], &[ix]);
    }

    // Ensure last_accrual_ts == ts (even if target_price was already within tolerance)
    if read_market_from(svm, keys).last_accrual_ts < ts {
        let ix = build_bet_ix(base.mint, keys, pusher_pk, 1_000, MarketOutcome::Yes);
        send_on_svm(svm, &base.payer, &[&base.pusher], &[ix]);
    }

    let final_p = current_price_at(svm, keys, ts);
    assert!(
        (final_p - target_price).abs() < 0.005,
        "push_price_to failed: wanted {target_price:.5}, got {final_p:.5}"
    );
}

fn prepare_scenario(
    base: &BaseTemplate,
    duration: i64,
    seed: u64,
    t_rem: i64,
    dt: i64,
    target_price: Option<f64>,
) -> PreparedScenario {
    assert!(t_rem > 0 && dt > 0 && t_rem + dt <= duration);
    let mut svm = clone_svm_raw(&base.svm);
    set_clock_on(&mut svm, START);

    let mut keys = MarketKeys::derive(FIXED_MARKET_ID);
    keys.start_ts = START;
    keys.expiry = (START + duration) as u64;
    keys.seed = seed;

    let payer_pk = BaseTemplate::pk(&base.payer);
    let warm_pk = BaseTemplate::pk(&base.trader_warm);

    let create_ix = build_create_market_ix(payer_pk, base.mint, &keys, seed, keys.expiry);
    send_on_svm(&mut svm, &base.payer, &[], &[create_ix]);

    let t_prev = START + duration - t_rem - dt;
    let now = START + duration - t_rem;

    if let Some(p_tgt) = target_price {
        // Give trader_warm both YES and NO inventory + warm ATAs at START.
        let b1 = build_bet_ix(base.mint, &keys, warm_pk, 2_000_000, MarketOutcome::Yes);
        let b2 = build_bet_ix(base.mint, &keys, warm_pk, 2_000_000, MarketOutcome::No);
        send_on_svm(&mut svm, &base.payer, &[&base.trader_warm], &[b1]);
        send_on_svm(&mut svm, &base.payer, &[&base.trader_warm], &[b2]);

        set_clock_on(&mut svm, t_prev);
        push_price_to(&mut svm, base, &keys, t_prev, p_tgt);
    } else {
        // Untouched P = 0.500000 exact: keep x == y, only initialize trader_warm ATAs.
        let ata_y = create_associated_token_account_idempotent(
            &payer_pk,
            &warm_pk,
            &keys.yes_mint,
            &TOKEN_PROGRAM,
        );
        let ata_n = create_associated_token_account_idempotent(
            &payer_pk,
            &warm_pk,
            &keys.no_mint,
            &TOKEN_PROGRAM,
        );
        send_on_svm(&mut svm, &base.payer, &[], &[ata_y, ata_n]);
    }

    set_clock_on(&mut svm, now);

    PreparedScenario { svm, keys, now }
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
struct CuMeasurement {
    label: String,
    price_before: f64,
    t_rem: i64,
    dt: i64,
    total_ix_cu: u64,
    accrual_cu: u64,
    other_ix_cu: u64,
    total_tx_cu: u64,
}

fn measure_ab(
    sc: &PreparedScenario,
    base: &BaseTemplate,
    user: &Keypair,
    ix: Instruction,
    label: &str,
) -> CuMeasurement {
    let m_before = read_market_from(&sc.svm, &sc.keys);
    let t_rem_old = m_before.end_ts - m_before.last_accrual_ts;
    let t_rem = m_before.end_ts - sc.now;
    let dt = sc.now - m_before.last_accrual_ts;
    let l_eff_old = l_effective(m_before.l_zero_fixed(), t_rem_old).unwrap();
    let price_before: f64 = price_from_reserves(
        m_before.reserve_yes_fixed(),
        m_before.reserve_no_fixed(),
        l_eff_old,
    )
    .unwrap()
    .to_num();

    let mut svm_a = clone_svm_raw(&sc.svm);
    let mut svm_b = clone_svm_raw(&sc.svm);
    pre_apply_accrual(&mut svm_b, &sc.keys, sc.now);

    let meta_a = send_on_svm(&mut svm_a, &base.payer, &[user], &[ix.clone()]);
    let meta_b = send_on_svm(&mut svm_b, &base.payer, &[user], &[ix]);

    // Proof of identical post-accrual execution:
    assert_eq!(
        svm_a.get_account(&addr(sc.keys.market)).unwrap().data,
        svm_b.get_account(&addr(sc.keys.market)).unwrap().data,
        "[{label}] Market account bytes diverged between Run A and Run B"
    );
    let user_pk = BaseTemplate::pk(user);
    for (name, pk) in [
        ("user_yes", ata(user_pk, sc.keys.yes_mint)),
        ("user_no", ata(user_pk, sc.keys.no_mint)),
        ("yes_pool", sc.keys.yes_pool),
        ("no_pool", sc.keys.no_pool),
    ] {
        assert_eq!(
            token_amount_from(&svm_a, pk),
            token_amount_from(&svm_b, pk),
            "[{label}] {name} balance diverged"
        );
    }
    assert_eq!(
        non_cu_logs(&meta_a),
        non_cu_logs(&meta_b),
        "[{label}] non-CU logs diverged"
    );

    let ix_a = parse_program_cu(&meta_a);
    let ix_b = parse_program_cu(&meta_b);
    let tx_a = meta_a.compute_units_consumed;
    let tx_b = meta_b.compute_units_consumed;
    assert_eq!(tx_a - ix_a, tx_b - ix_b, "[{label}] tx wrapper overhead diverged");
    assert!(ix_a > ix_b, "[{label}] expected Run A ({ix_a}) > Run B ({ix_b})");

    CuMeasurement {
        label: label.to_string(),
        price_before,
        t_rem,
        dt,
        total_ix_cu: ix_a,
        accrual_cu: ix_a - ix_b,
        other_ix_cu: ix_b,
        total_tx_cu: tx_a,
    }
}

fn print_row(m: &CuMeasurement) {
    let pct = (m.accrual_cu as f64) / (m.total_ix_cu as f64) * 100.0;
    println!(
        "{:<48} | P={:.5} | t_rem={:>7}s | dt={:>6}s | total={:>7} | accrual={:>7} ({:>5.1}%) | other={:>7} | tx_total={:>7}",
        m.label,
        m.price_before,
        m.t_rem,
        m.dt,
        m.total_ix_cu,
        m.accrual_cu,
        pct,
        m.other_ix_cu,
        m.total_tx_cu,
    );
}

#[test]
#[ignore = "manual CU profiler; run with --test cu_profile -- --ignored --nocapture"]
fn profile_cu_breakdown_across_states() {
    let base = BaseTemplate::new();
    let warm_pk = BaseTemplate::pk(&base.trader_warm);
    let cold_pk = BaseTemplate::pk(&base.trader_cold);

    // Log the fixed canonical PDA bumps so PDA overhead is explicitly known & constant.
    {
        let keys = MarketKeys::derive(FIXED_MARKET_ID);
        let (_, b_mkt) = Pubkey::find_program_address(&[b"market", keys.id.as_ref()], &PROGRAM_ID);
        let (_, b_vlt) = Pubkey::find_program_address(&[b"collateral_vault", keys.market.as_ref()], &PROGRAM_ID);
        let (_, b_ym) = Pubkey::find_program_address(&[b"yes_mint", keys.market.as_ref()], &PROGRAM_ID);
        let (_, b_nm) = Pubkey::find_program_address(&[b"no_mint", keys.market.as_ref()], &PROGRAM_ID);
        let (_, b_yp) = Pubkey::find_program_address(&[b"yes_pool", keys.market.as_ref()], &PROGRAM_ID);
        let (_, b_np) = Pubkey::find_program_address(&[b"no_pool", keys.market.as_ref()], &PROGRAM_ID);
        println!(
            "[FIXED PDAs] bumps: market={b_mkt} vault={b_vlt} yes_mint={b_ym} no_mint={b_nm} yes_pool={b_yp} no_pool={b_np}"
        );
    }

    // Sanity check 0: clone_svm_raw fidelity (exact 0 CU diff)
    {
        let mut sc = prepare_scenario(&base, DAY, SEED_100, DAY / 2, 3_600, Some(0.52));
        let ix = build_bet_ix(base.mint, &sc.keys, warm_pk, 200_000, MarketOutcome::Yes);
        let mut cloned = clone_svm_raw(&sc.svm);
        let meta_orig = send_on_svm(&mut sc.svm, &base.payer, &[&base.trader_warm], &[ix.clone()]);
        let meta_clone = send_on_svm(&mut cloned, &base.payer, &[&base.trader_warm], &[ix]);
        assert_eq!(parse_program_cu(&meta_orig), parse_program_cu(&meta_clone));
        println!(
            "[SANITY OK] clone_svm fidelity: orig_ix_cu == clone_ix_cu == {} (tx_overhead={} CU)",
            parse_program_cu(&meta_orig),
            meta_orig.compute_units_consumed - parse_program_cu(&meta_orig)
        );
    }

    let trade_amt = 200_000u64; // 0.2 USDT

    let run_state_suite = |name: &str, duration: i64, seed: u64, t_rem: i64, dt: i64, target_p: f64, amt: u64| {
        let sc = prepare_scenario(&base, duration, seed, t_rem, dt, Some(target_p));

        let b_warm_yes = measure_ab(
            &sc,
            &base,
            &base.trader_warm,
            build_bet_ix(base.mint, &sc.keys, warm_pk, amt, MarketOutcome::Yes),
            &format!("{name} | bet[warm,Yes]"),
        );
        let b_warm_no = measure_ab(
            &sc,
            &base,
            &base.trader_warm,
            build_bet_ix(base.mint, &sc.keys, warm_pk, amt, MarketOutcome::No),
            &format!("{name} | bet[warm,No]"),
        );
        let b_cold_yes = measure_ab(
            &sc,
            &base,
            &base.trader_cold,
            build_bet_ix(base.mint, &sc.keys, cold_pk, amt, MarketOutcome::Yes),
            &format!("{name} | bet[cold,Yes]"),
        );
        let s_yes = measure_ab(
            &sc,
            &base,
            &base.trader_warm,
            build_swap_ix(&sc.keys, warm_pk, amt, MarketOutcome::Yes),
            &format!("{name} | swap[No->Yes]"),
        );
        let s_no = measure_ab(
            &sc,
            &base,
            &base.trader_warm,
            build_swap_ix(&sc.keys, warm_pk, amt, MarketOutcome::No),
            &format!("{name} | swap[Yes->No]"),
        );

        for r in [&b_warm_yes, &b_warm_no, &b_cold_yes, &s_yes, &s_no] {
            print_row(r);
        }

        assert_eq!(b_warm_yes.accrual_cu, b_warm_no.accrual_cu);
        assert_eq!(b_warm_yes.accrual_cu, b_cold_yes.accrual_cu);
        assert_eq!(s_yes.accrual_cu, s_no.accrual_cu);
        let cross_diff = b_warm_yes.accrual_cu.abs_diff(s_yes.accrual_cu);
        println!(
            "    -> cross-check ({name}): bet_accrual={} vs swap_accrual={} (diff={} CU)",
            b_warm_yes.accrual_cu, s_yes.accrual_cu, cross_diff
        );
        assert!(cross_diff <= 100);
    };

    println!("\n=== PRIMARY MATRIX (24h market, duration=86400s, seed=100 USDT, trade=0.2 USDT, FIXED PDAs) ===");
    println!(
        "{:<48} | {:<9} | {:>8} | {:>7} | {:>13} | {:>21} | {:>13} | {:>14}",
        "Scenario / Instruction", "Price", "t_rem", "dt", "Total IX CU", "Accrual CU (%)", "Other IX CU", "Total TX CU"
    );
    println!("{}", "-".repeat(156));

    // S1a: Exact P = 0.50000 (z=0 degenerate fast path in exp_fixed)
    {
        let sc = prepare_scenario(&base, DAY, SEED_100, DAY / 2, DAY / 2, None);
        let b_warm = measure_ab(
            &sc,
            &base,
            &base.trader_warm,
            build_bet_ix(base.mint, &sc.keys, warm_pk, trade_amt, MarketOutcome::Yes),
            "S1a Mid(12h/24h, P=0.50000 exact)| bet[warm,Yes]",
        );
        let b_cold = measure_ab(
            &sc,
            &base,
            &base.trader_cold,
            build_bet_ix(base.mint, &sc.keys, cold_pk, trade_amt, MarketOutcome::Yes),
            "S1a Mid(12h/24h, P=0.50000 exact)| bet[cold,Yes]",
        );
        print_row(&b_warm);
        print_row(&b_cold);
        assert_eq!(b_warm.accrual_cu, b_cold.accrual_cu);
    }

    // S1b: Mid-market (~50% remaining, P ~ 0.52)
    run_state_suite("S1b Mid(12h/24h, P~0.52)", DAY, SEED_100, DAY / 2, 3_600, 0.52, trade_amt);

    // S2a: Near expiry (3 min remaining, P ~ 0.52)
    run_state_suite("S2a NearExp(3m/24h, P~0.52)", DAY, SEED_100, 180, 120, 0.52, trade_amt);

    // S2b: Near expiry (3 min remaining, P ~ 0.93)
    run_state_suite("S2b NearExp(3m/24h, P~0.93)", DAY, SEED_100, 180, 120, 0.93, trade_amt);

    // S3a: Extreme price central Acklam (0.90 < P <= 0.97575), P ~ 0.93
    run_state_suite("S3a ExtCentral(12h, P~0.93)", DAY, SEED_100, DAY / 2, 3_600, 0.93, trade_amt);

    // S3b: Extreme price Acklam upper tail (P > 0.97575), P ~ 0.985
    run_state_suite("S3b ExtTail(12h, P~0.985)", DAY, SEED_100, DAY / 2, 3_600, 0.985, trade_amt);

    // S3c: Extreme price deep tail (P > 0.99865, |u| > 3.0 -> 20-BS fallback), P ~ 0.9992
    run_state_suite("S3c DeepTail(12h, P~0.9992)", DAY, SEED_100, DAY / 2, 3_600, 0.9992, trade_amt);

    // S3d: Symmetric low extreme price (P ~ 0.015, lower Acklam tail < 0.02425)
    run_state_suite("S3d LowTail(12h, P~0.015)", DAY, SEED_100, DAY / 2, 3_600, 0.015, trade_amt);

    println!("\n=== DURATION SENSITIVITY (15m / 7d markets, FIXED PDAs) ===");
    run_state_suite("Dur-15m Mid(7.5m/15m, P~0.52)", 900, SEED_100, 450, 60, 0.52, trade_amt);
    run_state_suite("Dur-15m NearExp(2m/15m, P~0.52)", 900, SEED_100, 120, 60, 0.52, trade_amt);
    run_state_suite("Dur-15m ExtCentral(7.5m, P~0.93)", 900, SEED_100, 450, 60, 0.93, trade_amt);
    run_state_suite("Dur-15m ExtTail(7.5m, P~0.985)", 900, SEED_100, 450, 60, 0.985, trade_amt);
    run_state_suite("Dur-7d Mid(3.5d/7d, P~0.52)", WEEK, SEED_100, WEEK / 2, 3_600, 0.52, trade_amt);
    run_state_suite("Dur-7d NearExp(3m/7d, P~0.52)", WEEK, SEED_100, 180, 120, 0.52, 50_000);
    run_state_suite("Dur-7d ExtTail(3.5d/7d, P~0.985)", WEEK, SEED_100, WEEK / 2, 3_600, 0.985, trade_amt);

    println!("\n=== PRICE SWEEP (24h market, t_rem=43200s, dt=3600s, bet[warm,Yes] & swap[No->Yes], FIXED PDAs) ===");
    for target_p in [0.505, 0.52, 0.55, 0.60, 0.70, 0.80, 0.90, 0.93, 0.97, 0.98, 0.99, 0.999] {
        let sc = prepare_scenario(&base, DAY, SEED_100, DAY / 2, 3_600, Some(target_p));
        let mb = measure_ab(
            &sc,
            &base,
            &base.trader_warm,
            build_bet_ix(base.mint, &sc.keys, warm_pk, trade_amt, MarketOutcome::Yes),
            &format!("Sweep P~{target_p:<5} | bet[warm,Yes]"),
        );
        let ms = measure_ab(
            &sc,
            &base,
            &base.trader_warm,
            build_swap_ix(&sc.keys, warm_pk, trade_amt, MarketOutcome::Yes),
            &format!("Sweep P~{target_p:<5} | swap[No->Yes]"),
        );
        print_row(&mb);
        print_row(&ms);
    }

    println!("\n=== dt SENSITIVITY (24h market, t_rem=43200s, P~0.52, FIXED PDAs) ===");
    for dt in [1i64, 60, 3_600, 21_600] {
        let sc = prepare_scenario(&base, DAY, SEED_100, DAY / 2, dt, Some(0.52));
        let m = measure_ab(
            &sc,
            &base,
            &base.trader_warm,
            build_bet_ix(base.mint, &sc.keys, warm_pk, trade_amt, MarketOutcome::Yes),
            &format!("dt={dt:>5}s | bet[warm,Yes]"),
        );
        print_row(&m);
    }
}
