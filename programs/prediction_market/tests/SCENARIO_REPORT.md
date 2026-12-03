# Spec test report

Last green run (2026-12-03, **197 passed**):

| Target | Result |
| :--- | :--- |
| `prediction_market` lib | 72 passed |
| `econ_settlement` | 32 passed |
| `spec_scenarios` | 55 passed |
| `ocr2_settle` | 34 passed |
| `exit_to_collateral` | 4 passed |

```
cargo test -p prediction_market --lib --test spec_scenarios --test econ_settlement --test ocr2_settle --test exit_to_collateral -- --test-threads=1
```

- Route: LiteSVM. Clock via the `Clock` sysvar.
- Spec and econ sign OCR2 reports in `harness/chainlink.rs` against the allowlisted BTC state (`f = 1`, two test signers, captured `r_max`). That is how price and timestamp stay controllable.
- `ocr2_settle` loads captured BTC/ETH state and transmits, covers `take_snapshot` negative/permissionless boundary checks, `verify_report` edge cases (`f = 0` / `f = 2`, short/unaligned/malformed signatures, invalid recovery id), `i64` median overflow rejection, and both snapshot-`StaleBurn` coverage and realistic monotonic-clock `take_snapshot` window vs `StaleBurn` behavior.
- Program: `CYVpaizqcMaoqPfBaMABPAH3xpPaC6iCuWiViXjeHuER`, local `target/deploy/prediction_market.so`.
- Expected values: README spec + `oracle/pm_amm_math.py` + `oracle/protocol_sim.py`.
- Ledger: Open markets require exact complete-set backing. Resolved markets require `vault == winner supply`. Voids require `vault >= floor(yes/2) + floor(no/2)`. Signed accounting tracks `drift = phys - (book + pending)` and `deficit = (-drift).max(0)`: `assert_ok` caps `|drift| <= min(ops + 2, 2.5)` and `deficit <= 1.5`, while walks use `assert_walk_ok` with `(11.0, 2.0)` (`p_random_walk_invariants`), `(9.0, 2.0)` (`e_walk_open_backing_then_settle_and_claim`), and `(30.0, 3.0)` (`e_warped_multi_lp_walk_full_exit_and_claim`).
- Measured LiteSVM CU (`spec_scenarios::a_closed_loop` & `exit_to_collateral`): `create cu=181177`, `bet cu=313678` (under the 400k LiteSVM local simulation ceiling), `swap cu=223897`, `exit_to_collateral cu=332398` (YES→USDC) / `334108` (NO→USDC). On-chain Devnet measurements (post-`compute_accrual` rewrite, slot `529050108`+) are lower thanks to Devnet's SPL p-token runtime: `user_bet_on` measures ~250k–280k CU warm (~275k–315k CU on a first bet creating both outcome ATAs), `exit_to_collateral` measures ~246k CU, `create_market` ~117k–143k CU, and `resolve_market` ~118k–119k CU (see root README).

See `README.md` in this directory for invariants and caps.

## Chain vs older wording

- Settlement is Chainlink OCR2, not a Pyth `PriceUpdateV2`.
- `StaleBurn` sets status and `finish_ts` only. It does not keep the late price.
- Original "Burn" is `StaleBurn` (later print > expiry + 10s) and `WindowBurn` (void after T+48h).
- `burn_account` also closes the snapshot PDA.
- After `CLAIM_WINDOW` the creator sweeps leftover vault; that is the README spec, not an untested hole.
- `add_liquidity` rounding regression: `e_repeated_skewed_add_liquidity_deficit_bricks_last_lp_exit` in `econ_settlement.rs` is active in the regression suite (no longer `#[ignore]`) covering the `checked_ceil` fix (`bd24f67`), which is deployed on Devnet via the 2026-11-28 same-ID program upgrade (`ade72e2`).
- 2026-12-03 same-ID Devnet program upgrade (slot `529050108`): deployed direct `sqrt(t_rem_new / t_rem_old)` reserve scaling in `compute_accrual` (`e1581c7`) and atomic single-side `exit_to_collateral` (`1f03e6e`).
