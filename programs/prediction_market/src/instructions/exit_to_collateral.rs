use anchor_lang::context::{Context, CpiContext};
use anchor_lang::prelude::*;
use anchor_lang::{require, Accounts};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_2022::{burn, transfer_checked, Burn, TransferChecked};
use anchor_spl::token_interface::*;
use fixed::types::I80F48;
use crate::{Market, MarketOutcome, SwapSide};
use crate::state::*;
use crate::error::ErrorCode;
use crate::math::{apply_accrual, compute_accrual, compute_swap_output, l_effective};

#[derive(Accounts)]
#[instruction(param: ExitToCollateralParams)]
pub struct ExitToCollateral<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,

    #[account(
        mut,
        constraint = market.status == MarketStatus::Open @ ErrorCode::MarketNotOpen,
        constraint = (clock.unix_timestamp as u64) < market.expiry @ ErrorCode::MarketExpired,
        seeds = [b"market", market.id.as_ref()],
        bump = market.bump,
    )]
    pub market: Box<Account<'info, Market>>,

    #[account(
        init_if_needed,
        payer = signer,
        associated_token::mint = collateral_mint,
        associated_token::authority = signer,
        associated_token::token_program = token_program
    )]
    pub collateral_ata: Box<InterfaceAccount<'info, TokenAccount>>, // user collateral ATA

    #[account(address = market.collateral_mint)]
    pub collateral_mint: Box<InterfaceAccount<'info, Mint>>, // collateral mint

    #[account(
        mut,
        seeds = [b"collateral_vault", market.key().as_ref()],
        token::mint = collateral_mint,
        token::authority = market,
        bump = market.market_collateral_bump,
    )]
    pub collateral_vault: Box<InterfaceAccount<'info, TokenAccount>>, // collateral vault

    #[account(
        mut,
        mint::decimals = collateral_mint.decimals,
        mint::authority = market,
        seeds = [b"yes_mint", market.key().as_ref()],
        bump
    )]
    pub yes_mint: Box<InterfaceAccount<'info, Mint>>, // mint

    #[account(
        mut,
        mint::decimals = collateral_mint.decimals,
        mint::authority = market,
        seeds = [b"no_mint", market.key().as_ref()],
        bump
    )]
    pub no_mint: Box<InterfaceAccount<'info, Mint>>, // mint

    #[account(
        mut,
        token::authority = signer,
        token::token_program = token_program,
        constraint = (
            (param.token_type == MarketOutcome::Yes && token_ata.mint == no_mint.key())
            || (param.token_type == MarketOutcome::No && token_ata.mint == yes_mint.key())
        ) @ ErrorCode::InvalidMint,
    )]
    pub token_ata: Box<InterfaceAccount<'info, TokenAccount>>, // user token ATA

    #[account(
        mut,
        token::mint = yes_mint,
        token::authority = market,
        seeds = [b"yes_pool", market.key().as_ref()],
        bump
    )]
    pub yes_pool: Box<InterfaceAccount<'info, TokenAccount>>, // Yes pool

    #[account(
        mut,
        token::mint = no_mint,
        token::authority = market,
        seeds = [b"no_pool", market.key().as_ref()],
        bump
    )]
    pub no_pool: Box<InterfaceAccount<'info, TokenAccount>>, // No pool

    pub clock: Sysvar<'info, Clock>,

    pub associated_token_program: Program<'info, AssociatedToken>,

    pub token_program: Interface<'info, TokenInterface>,

    pub system_program: Program<'info, System>,
}

#[derive(AnchorSerialize, AnchorDeserialize)]
pub struct ExitToCollateralParams {
    pub min_out: u64,
    pub amount_in: u64,
    pub swap_amount: u64,
    pub token_type: MarketOutcome,
}

pub fn exit_to_collateral(ctx: Context<ExitToCollateral>, param: ExitToCollateralParams) -> Result<()> {
    require!(
        param.amount_in > 0
            && param.swap_amount > 0
            && param.swap_amount < param.amount_in,
        ErrorCode::InvalidAmount
    );
    require!(ctx.accounts.token_ata.amount >= param.amount_in, ErrorCode::InsufficientBalance);

    let market = &mut ctx.accounts.market;
    let now = ctx.accounts.clock.unix_timestamp;
    let accrual = compute_accrual(market, now)?;
    apply_accrual(market, &accrual);

    require!(
        market.reserve_yes_fixed() > I80F48::ZERO
            && market.reserve_no_fixed() > I80F48::ZERO,
        ErrorCode::EmptyPool
    );
    let total_shares = market.total_lp_shares_fixed();
    require!(total_shares > I80F48::ZERO, ErrorCode::InvalidLiquidity);

    let remaining_ts = market.end_ts.checked_sub(now).ok_or(ErrorCode::MarketExpired)?;
    let l_eff = l_effective(market.l_zero_fixed(), remaining_ts)?;

    let decimals = ctx.accounts.collateral_mint.decimals;
    let seeds: &[&[&[u8]]] = &[&[b"market", market.id.as_ref(), &[market.bump]]];
    let token_program = ctx.accounts.token_program.key();

    // ======================== swap part of position into opposite token ========================

    let swap_in_amount = param.swap_amount;
    let kept_amount = param.amount_in.checked_sub(swap_in_amount).ok_or(ErrorCode::MathOverflow)?;

    // Input-leg fee
    let fee_bps = market.current_fee_bps(now)?;
    let in_service_fee = I80F48::from_num(swap_in_amount)
        .checked_mul(I80F48::from_num(fee_bps)).ok_or(ErrorCode::MathOverflow)?
        .checked_div(I80F48::from_num(10_000)).ok_or(ErrorCode::MathOverflow)?;
    // Net input amount entering the AMM pool after fee
    let net_in = I80F48::from_num(swap_in_amount)
        .checked_sub(in_service_fee).ok_or(ErrorCode::MathOverflow)?;

    match param.token_type {
        MarketOutcome::Yes => {
            // No to Yes
            // 1. Compute swap output (No -> Yes)
            let result = compute_swap_output(
                market.reserve_yes_fixed(),
                market.reserve_no_fixed(),
                l_eff,
                net_in,
                SwapSide::No,
                SwapSide::Yes,
            )?;
            // 2. Calculate output-leg fee and mergeable pair count
            let out_service_fee = result.output
                .checked_mul(I80F48::from_num(fee_bps)).ok_or(ErrorCode::MathOverflow)?
                .checked_div(I80F48::from_num(10_000)).ok_or(ErrorCode::MathOverflow)?;
            let swap_out = result.output
                .checked_sub(out_service_fee).ok_or(ErrorCode::MathOverflow)?
                .to_num::<u64>();
            let merge_amount = kept_amount.min(swap_out);
            let excess = swap_out.checked_sub(merge_amount).ok_or(ErrorCode::MathOverflow)?;
            let total_out_fee = out_service_fee
                .checked_add(I80F48::from_num(excess)).ok_or(ErrorCode::MathOverflow)?;

            // 3. Check slippage
            require!(merge_amount > 0 && merge_amount >= param.min_out, ErrorCode::SlippageExceeded);

            // 4. Transfer swapped No into No pool
            let no_input_account = TransferChecked {
                from: ctx.accounts.token_ata.to_account_info(),
                mint: ctx.accounts.no_mint.to_account_info(),
                to: ctx.accounts.no_pool.to_account_info(),
                authority: ctx.accounts.signer.to_account_info(),
            };
            let no_input_context = CpiContext::new(token_program, no_input_account);
            transfer_checked(no_input_context, swap_in_amount, decimals)?;

            // ======================== merge paired tokens into collateral ========================

            // 1. Burn paired No from user's ATA
            let no_burn_account = Burn {
                mint: ctx.accounts.no_mint.to_account_info(),
                from: ctx.accounts.token_ata.to_account_info(),
                authority: ctx.accounts.signer.to_account_info(),
            };
            let no_burn_context = CpiContext::new(token_program, no_burn_account);
            burn(no_burn_context, merge_amount)?;

            // 2. Burn matching Yes directly from Yes pool (any excess is credited to LPs below)
            let yes_burn_account = Burn {
                mint: ctx.accounts.yes_mint.to_account_info(),
                from: ctx.accounts.yes_pool.to_account_info(),
                authority: market.to_account_info(),
            };
            let yes_burn_context = CpiContext::new_with_signer(token_program, yes_burn_account, seeds);
            burn(yes_burn_context, merge_amount)?;

            // 3. Pay collateral 1:1 to user
            let collateral_cpi_account = TransferChecked {
                from: ctx.accounts.collateral_vault.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.collateral_ata.to_account_info(),
                authority: market.to_account_info(),
            };
            let collateral_cpi_context = CpiContext::new_with_signer(token_program, collateral_cpi_account, seeds);
            transfer_checked(collateral_cpi_context, merge_amount, decimals)?;

            // ======================== update market state ========================

            let fee_in_per_share = in_service_fee
                .checked_div(total_shares).ok_or(ErrorCode::MathOverflow)?;
            let fee_out_per_share = total_out_fee
                .checked_div(total_shares).ok_or(ErrorCode::MathOverflow)?;

            let new_cum_yes_per_share = market.cum_yes_per_share_fixed()
                .checked_add(fee_out_per_share).ok_or(ErrorCode::MathOverflow)?;
            let new_cum_no_per_share = market.cum_no_per_share_fixed()
                .checked_add(fee_in_per_share).ok_or(ErrorCode::MathOverflow)?;

            market.set_cum_yes_per_share_fixed(new_cum_yes_per_share);
            market.set_cum_no_per_share_fixed(new_cum_no_per_share);
            market.set_reserve_yes_fixed(result.x_new);
            market.set_reserve_no_fixed(result.y_new);

            msg!("exit to collateral---------");
            msg!("user {:?} exited No for {:?} collateral", ctx.accounts.signer.key(), merge_amount);
        }

        MarketOutcome::No => {
            // Yes to No (user holds Yes, swaps part into No, then merges Yes + No -> collateral)
            // 1. Compute swap output (Yes -> No)
            let result = compute_swap_output(
                market.reserve_yes_fixed(),
                market.reserve_no_fixed(),
                l_eff,
                net_in,
                SwapSide::Yes,
                SwapSide::No,
            )?;
            // 2. Calculate output-leg fee and mergeable pair count
            let out_service_fee = result.output
                .checked_mul(I80F48::from_num(fee_bps)).ok_or(ErrorCode::MathOverflow)?
                .checked_div(I80F48::from_num(10_000)).ok_or(ErrorCode::MathOverflow)?;
            let swap_out = result.output
                .checked_sub(out_service_fee).ok_or(ErrorCode::MathOverflow)?
                .to_num::<u64>();
            let merge_amount = kept_amount.min(swap_out);
            let excess = swap_out.checked_sub(merge_amount).ok_or(ErrorCode::MathOverflow)?;
            let total_out_fee = out_service_fee
                .checked_add(I80F48::from_num(excess)).ok_or(ErrorCode::MathOverflow)?;

            // 3. Check slippage
            require!(merge_amount > 0 && merge_amount >= param.min_out, ErrorCode::SlippageExceeded);

            // 4. Transfer swapped Yes into Yes pool
            let yes_input_account = TransferChecked {
                from: ctx.accounts.token_ata.to_account_info(),
                mint: ctx.accounts.yes_mint.to_account_info(),
                to: ctx.accounts.yes_pool.to_account_info(),
                authority: ctx.accounts.signer.to_account_info(),
            };
            let yes_input_context = CpiContext::new(token_program, yes_input_account);
            transfer_checked(yes_input_context, swap_in_amount, decimals)?;

            // ======================== merge paired tokens into collateral ========================

            // 1. Burn paired Yes from user's ATA
            let yes_burn_account = Burn {
                mint: ctx.accounts.yes_mint.to_account_info(),
                from: ctx.accounts.token_ata.to_account_info(),
                authority: ctx.accounts.signer.to_account_info(),
            };
            let yes_burn_context = CpiContext::new(token_program, yes_burn_account);
            burn(yes_burn_context, merge_amount)?;

            // 2. Burn matching No directly from No pool (any excess is credited to LPs below)
            let no_burn_account = Burn {
                mint: ctx.accounts.no_mint.to_account_info(),
                from: ctx.accounts.no_pool.to_account_info(),
                authority: market.to_account_info(),
            };
            let no_burn_context = CpiContext::new_with_signer(token_program, no_burn_account, seeds);
            burn(no_burn_context, merge_amount)?;

            // 3. Pay collateral 1:1 to user
            let collateral_cpi_account = TransferChecked {
                from: ctx.accounts.collateral_vault.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.collateral_ata.to_account_info(),
                authority: market.to_account_info(),
            };
            let collateral_cpi_context = CpiContext::new_with_signer(token_program, collateral_cpi_account, seeds);
            transfer_checked(collateral_cpi_context, merge_amount, decimals)?;

            // ======================== update market state ========================

            let fee_in_per_share = in_service_fee
                .checked_div(total_shares).ok_or(ErrorCode::MathOverflow)?;
            let fee_out_per_share = total_out_fee
                .checked_div(total_shares).ok_or(ErrorCode::MathOverflow)?;

            let new_cum_yes_per_share = market.cum_yes_per_share_fixed()
                .checked_add(fee_in_per_share).ok_or(ErrorCode::MathOverflow)?;
            let new_cum_no_per_share = market.cum_no_per_share_fixed()
                .checked_add(fee_out_per_share).ok_or(ErrorCode::MathOverflow)?;

            market.set_cum_yes_per_share_fixed(new_cum_yes_per_share);
            market.set_cum_no_per_share_fixed(new_cum_no_per_share);
            market.set_reserve_yes_fixed(result.x_new);
            market.set_reserve_no_fixed(result.y_new);

            msg!("exit to collateral---------");
            msg!("user {:?} exited Yes for {:?} collateral", ctx.accounts.signer.key(), merge_amount);
        }
    }

    Ok(())
}
