use anchor_lang::prelude::*;

#[derive(AnchorDeserialize, AnchorSerialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum MarketStatus {
    Open,
    Resolved,
    WindowBurn, // voided: resolution window expired
    StaleBurn, // voided: settlement oracle report exceeded max delay
}

#[derive(AnchorDeserialize, AnchorSerialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum MarketOutcome {
    Yes,
    No,
}