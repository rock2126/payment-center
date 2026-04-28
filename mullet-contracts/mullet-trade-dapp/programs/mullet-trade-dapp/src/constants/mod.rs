// 常量

pub const MAX_LEVERAGE_MULTIPLE: u32 = 1000;    // 最大杠杆倍数

pub const ANCHOR_DISCRIMINATOR_SIZE: usize = 8;     // 大小

pub const OWNER: &str = "8UbHfAezAciyHJpJDDHK5WV6ipngyf228HBxPzvhv54y";     // 限制仅限合约所有者调用

/// MUSD 铸币权限地址（将来替换为多签地址）
pub const MINT_AUTHORITY: &str = "8UbHfAezAciyHJpJDDHK5WV6ipngyf228HBxPzvhv54y";

/// MUSD SPL Token 铸币地址
pub const MUSD_MINT: &str = "MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd";

/// MUSD 账户 PDA seed（区别于 USDC 账户的 "token-tradeAccount"）
pub const MUSD_ACCOUNT_SEED: &[u8] = b"musd-tradeAccount";

/// MusdConfig 全局配置 PDA seed（紧急暂停机制）
pub const MUSD_CONFIG_SEED: &[u8] = b"musd-config";