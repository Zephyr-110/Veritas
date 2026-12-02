use anchor_lang::*;
use anchor_lang::error::Error;
use anchor_lang::prelude::Pubkey;
use crate::state::*;
use fixed::types::I80F48;
use crate::error::ErrorCode;
use crate::math::VerifiedReport;

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub expiry: u64, // expiry; the program must check it, caller has to pass it in
    pub creator: Pubkey, // the house
    pub id: [u8; 16],
    pub bump: u8,
    pub yes_mint: Pubkey, // the market's own mint
    pub no_mint: Pubkey, // the market's own mint
    pub status: MarketStatus, // current status
    pub collateral_mint: Pubkey, // which token is used for settlement
    pub winner: Option<MarketOutcome>, // who won
    pub market_collateral_bump: u8, // market collateral bump
    pub prediction: [u8; 64],
    pub finish_ts: u64, // timestamp when the market was finalized

    pub l_zero: i128, // initial liquidity parameter
    pub last_accrual_ts: i64, // timestamp of the last accrual
    pub cum_yes_per_share: i128, // cumulative Yes tokens per LP share
    pub cum_no_per_share: i128, // cumulative No tokens per LP share

    pub reserve_yes: i128,
    pub reserve_no: i128,
    pub total_lp_shares: i128,
    pub start_ts: i64,
    pub end_ts: i64,

    pub ocr2_state: Pubkey, // Chainlink OCR2 feed state account bound to this market
    pub threshold: i64, // price threshold
    pub decimals: u8, // price feed decimals
    pub settle_above: bool, // if true, Yes wins when settled_price >= threshold; if false, Yes wins when settled_price < threshold

    pub settled_price: i64, // oracle price reading used for settlement
    pub settled_publish_time: i64, // publish timestamp of the settlement reading
}

impl Market {
    pub fn yes_or_no(&self) -> Option<Pubkey> {
        match self.winner {
            Some(MarketOutcome::Yes) => Some(self.yes_mint),
            Some(MarketOutcome::No) => Some(self.no_mint),
            None => None
        }
    }

    pub fn l_zero_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.l_zero)
    }

    pub fn set_l_zero_fixed(&mut self, v: I80F48) {
        self.l_zero = v.to_bits();
    }

    pub fn cum_yes_per_share_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.cum_yes_per_share)
    }

    pub fn set_cum_yes_per_share_fixed(&mut self, v: I80F48) {
        self.cum_yes_per_share = v.to_bits();
    }

    pub fn cum_no_per_share_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.cum_no_per_share)
    }

    pub fn set_cum_no_per_share_fixed(&mut self, v: I80F48) {
        self.cum_no_per_share = v.to_bits();
    }

    pub fn total_lp_shares_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.total_lp_shares)
    }

    pub fn set_total_lp_shares_fixed(&mut self, v: I80F48) {
        self.total_lp_shares = v.to_bits();
    }

    pub fn reserve_yes_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.reserve_yes)
    }

    pub fn set_reserve_yes_fixed(&mut self, v: I80F48) {
        self.reserve_yes = v.to_bits();
    }

    pub fn reserve_no_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.reserve_no)
    }

    pub fn set_reserve_no_fixed(&mut self, v: I80F48) {
        self.reserve_no = v.to_bits();
    }

    pub fn resolved(&self) -> bool {
        matches!(self.status, MarketStatus::Resolved | MarketStatus::WindowBurn | MarketStatus::StaleBurn)
    }

    pub fn current_fee_bps(&self, now: i64) -> Result<u64> {
        let remain_ts = self.end_ts.checked_sub(now).ok_or(ErrorCode::MathOverflow)?;
        let total_ts = self.end_ts.checked_sub(self.start_ts).ok_or(ErrorCode::MathOverflow)?;
        crate::math::pm_math::service_fee(
            I80F48::from_num(remain_ts),
            I80F48::from_num(total_ts),
        )
    }
}

#[account]
#[derive(InitSpace)]
pub struct LpPosition {
    pub owner: Pubkey,
    pub shares: i128,
    pub checkpoint_yes: i128,
    pub checkpoint_no: i128,
    pub bump: u8,
}

impl LpPosition {
    pub fn shares_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.shares)
    }

    pub fn set_shares_fixed(&mut self, v: I80F48) {
        self.shares = v.to_bits();
    }

    pub fn checkpoint_yes_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.checkpoint_yes)
    }

    pub fn set_checkpoint_yes_fixed(&mut self, v:I80F48) {
        self.checkpoint_yes = v.to_bits();
    }

    pub fn checkpoint_no_fixed(&self) -> I80F48 {
        I80F48::from_bits(self.checkpoint_no)
    }

    pub fn set_checkpoint_no_fixed(&mut self, v:I80F48) {
        self.checkpoint_no = v.to_bits();
    }
}

impl LpPosition {
    pub const LEN: usize = 32 + 16 + 16 + 16 + 1;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct EpochRound {
    pub epoch: u32,
    pub round: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct Snapshot {
    pub at: EpochRound,
    pub counter: u32,
    pub price: i128,
    pub ts: i64,
}

#[account]
#[derive(Default, InitSpace)]
pub struct MarketSnapshot {
    #[max_len(16)]
    pub entries: Vec<Snapshot>,
    pub bump: u8,
}

impl MarketSnapshot {
    pub fn snapshot_matches(&self, pre: &VerifiedReport, post: &VerifiedReport) -> bool {
        for (i, x) in self.entries.iter().enumerate() {
            if x.at.epoch != pre.epoch || x.at.round != pre.round {
                continue;
            }
            if let Some(next) = self.entries.get(i + 1) {
                return next.counter == x.counter + 1
                    && next.at.round == post.round
                    && next.at.epoch == post.epoch;
            }
            return false;
        }
        false
    }
}