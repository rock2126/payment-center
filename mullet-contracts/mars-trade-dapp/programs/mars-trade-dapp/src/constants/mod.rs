// 常量

pub const MAX_LEVERAGE_MULTIPLE: u32 = 1000;    // 最大杠杆倍数

pub const ANCHOR_DISCRIMINATOR_SIZE: usize = 8;     // 大小

pub const OWNER: &str = "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd";     // 限制仅限合约所有者调用

/// MUSD 铸币权限地址（将来替换为多签地址）
pub const MINT_AUTHORITY: &str = "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd";

/// MUSD SPL Token 铸币地址（部署后填入实际地址）
/// ⚠️ 部署前必须替换为链上真实的 MUSD mint pubkey
pub const MUSD_MINT: &str = "MUSDxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

/// MUSD 账户 PDA seed（区别于 USDC 账户的 "token-tradeAccount"）
pub const MUSD_ACCOUNT_SEED: &[u8] = b"musd-tradeAccount";