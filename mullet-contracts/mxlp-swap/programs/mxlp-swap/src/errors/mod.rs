use anchor_lang::prelude::*;

#[error_code]
pub enum ErrorCode {
    
    #[msg("Repeat Apply Redeem")]
    RepeatApplyRedeem,
    
    #[msg("Only owner can call this function!")]
    NotOwner,

    #[msg("Invalid LP vault: must be the authorized USDC vault owned by the known LP vault owner")]
    InvalidLpVault,

    #[msg("Invalid USDC mint: must be the USDC mint this program was built for")]
    InvalidUsdcMint,

    #[msg("Arithmetic overflow / conversion out of range")]
    MathOverflow,

    #[msg("Amount must be greater than zero")]
    ZeroAmount,

    #[msg("Computed MXLP amount is zero: deposit too small for the current share price")]
    ZeroSharesMinted,

    #[msg("Slippage: output is below the caller supplied minimum")]
    SlippageExceeded,

    #[msg("First deposit is below the minimum bootstrap amount")]
    FirstDepositTooSmall,

    #[msg("Invalid vault state: vault holds assets but no MXLP shares exist")]
    VaultAssetsWithoutShares,

    #[msg("Invalid vault state: MXLP shares exist but the vault holds no assets")]
    VaultSharesWithoutAssets,

    #[msg("Redeem token account does not belong to the redeem address of the record")]
    InvalidRedeemAccount,
}

