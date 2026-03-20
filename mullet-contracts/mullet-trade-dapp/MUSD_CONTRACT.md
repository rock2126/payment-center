# MUSD 铸币/销毁技术规范与合约评审

> 合约路径：`programs/mars-trade-dapp/src/musd/`  
> 最后更新：2026-03-20

---

## 一、文档概述

### 1.1 文档目的

本文档整合 MUSD 铸币/销毁业务流程 MRD 与当前合约实现评审，明确：

- MUSD 的业务流程与技术接口规范（供后端、前端、运维参考）
- 当前合约实现状态（供合约开发参考）
- 上线前必须修复的缺口清单

### 1.2 MUSD 基本信息

| 属性 | 值 |
|------|-----|
| 代币类型 | Solana 链 SPL 标准稳定币 |
| 锚定比例 | 1:1 锚定 USDC |
| 铸币地址 | 待部署后确定（当前合约为占位符，**上线前必须替换**） |
| mint_authority | 平台多签钱包（当前为单签 `MINT_AUTHORITY`，上线前切换 Squads 多签） |
| 精度 | 6 位小数（与 USDC 一致） |
| 程序 ID | `Bjy722TWt5mkJ6pk9wkHUvW4GuwserAhSBH9J39x2Lu` |

---

## 二、铸币流程（Mint）

### 2.1 业务流程

#### 用户资产流转

1. 用户将多链资产（ETH、BTC、BSC-USDT 等）通过平台集成的 Swap / Bridge 服务转换为 Solana 链 USDC
2. 转换后的 USDC 转入平台为用户生成的专属 USDC 交易账户地址
3. 平台触发 USDC 归集流程，将用户专属地址中的 USDC 统一归集至平台指定归集地址（冷/热钱包，可配置）

#### 铸币触发与执行

1. 平台监听到 USDC 到账（需完成 **12 个 Solana 区块确认**）后，先执行 USDC 归集
2. 归集完成（需完成 **12 个区块确认**）后，验证归集 USDC 数量与用户转入数量一致、归集地址正确
3. 平台对 USDC 到账及归集进行风控校验（排除异常转账、高频、洗钱等）
4. 校验通过后，平台调用合约 `mint_to` 接口，为用户铸出等额 MUSD
5. MUSD 转入用户链上 MUSD PDA 账户，平台更新用户 MUSD 余额

#### 流程时序（铸币）
```
用户                 跨链/Swap服务          平台后端              MUSD合约            Solana链
 │──发起多链资产转换─────►│                    │                    │                   │
 │                        │──完成兑换，转USDC──►│                    │                   │
 │                        │                    │──触发USDC到账事件──►│                   │
 │                        │                    │◄─────────────────────────────────────── │ (12块确认)
 │                        │                    │──发起USDC归集──────────────────────────►│
 │                        │                    │◄────────────────────────────────────── │ (12块确认)
 │                        │                    │──风控校验──►│      │                   │
 │                        │                    │──调用mintTo────────►│                   │
 │                        │                    │             │──执行铸币─────────────────►│
 │                        │                    │             │◄──────────────────────── │
 │                        │                    │◄──MintEvent─│      │                   │
 │                        │                    │──更新用户余额│      │                   │
 │◄──通知铸币完成─────────────────────────────── │                                        │
```

### 2.2 合约接口：`mint_to`

```rust
pub fn mint_to(
    ctx: Context<MintToMusd>,
    trade_account_id: String,  // 平台交易账户 ID（链下系统 ID）
    amount: u64,               // 铸币数量（MUSD 最小单位，与 USDC 到账数量一致）
) -> Result<()>
```

**账户参数：**

| 账户 | 说明 |
|------|------|
| `mint_authority` | 平台铸币权限地址（Signer，必须匹配 `MINT_AUTHORITY` 常量） |
| `musd_mint` | MUSD SPL Token 铸币地址（必须匹配 `MUSD_MINT` 常量） |
| `musd_token_account` | 用户 MUSD PDA 账户（seed: `["musd-tradeAccount", trade_account_id]`） |
| `token_program` | SPL Token / Token-2022 程序 |

**链上校验：**

- `amount > 0`
- `musd_mint.key() == MUSD_MINT`（防止传入假 mint）
- `musd_mint.mint_authority.contains(&mint_authority.key())`（链上授权一致性）
- `mint_authority.key() == MINT_AUTHORITY`（access_control）

**触发事件：**
```rust
MintEvent {
    trade_account_id: String,
    destination: Pubkey,   // 用户 MUSD PDA 账户地址
    amount: u64,
    timestamp: i64,        // Unix 秒
}
```

---

## 三、销毁流程（Burn）

### 3.1 业务流程

#### 用户出金申请

1. 用户在平台发起出金申请，填写 Solana USDC 到账地址，提交出金 MUSD 数量
2. 平台风控审核：检查用户 MUSD 余额是否充足、是否存在异常交易行为

#### 销毁与出金执行

1. 审核通过后，平台调用合约 `burn_musd` 接口销毁用户 MUSD
2. 平台将等额 USDC 从热钱包转入用户指定 Solana USDC 地址
3. 确认 USDC 到账后，平台更新用户 MUSD 余额，完成出金

#### 流程时序（销毁/出金）
```
用户                    平台后端              MUSD合约            Solana链
 │──提交出金申请（MUSD数量、USDC地址）──►│                    │           │
 │                        │──风控审核──►│      │              │           │
 │                        │            │      │              │           │
 │   [审核不通过]          │            │      │              │           │
 │◄──通知驳回─────────────│            │      │              │           │
 │                        │            │      │              │           │
 │   [审核通过]            │            │      │              │           │
 │                        │──调用burn_musd─────►│              │           │
 │                        │            │──执行销毁──────────────────────── ►│
 │                        │            │◄────────────────────────────────── │
 │                        │◄──BurnEvent─│     │              │           │
 │                        │──更新用户MUSD余额                 │           │
 │                        │──发起USDC转账──────────────────────────────── ►│
 │                        │◄──确认USDC到账───────────────────────────────── │
 │◄──通知出金完成──────────│                                                │
```

### 3.2 合约接口：`burn_musd`

```rust
pub fn burn_musd(
    ctx: Context<BurnMusd>,
    trade_account_id: String,  // 平台交易账户 ID
    amount: u64,               // 销毁数量（MUSD 最小单位，与出金数量一致）
) -> Result<()>
```

**账户参数：**

| 账户 | 说明 |
|------|------|
| `signer` | 平台操作员（Signer，必须匹配 `MINT_AUTHORITY` 常量） |
| `musd_mint` | MUSD SPL Token 铸币地址（必须匹配 `MUSD_MINT` 常量） |
| `musd_token_account` | 用户 MUSD PDA 账户（seed: `["musd-tradeAccount", trade_account_id]`，PDA 自授权） |
| `token_program` | SPL Token / Token-2022 程序 |

**链上校验：**

- `amount > 0`
- `musd_token_account.amount >= amount`（余额充足，防止透支）
- `musd_mint.key() == MUSD_MINT`
- `signer.key() == MINT_AUTHORITY`（access_control）

**触发事件：**
```rust
BurnEvent {
    trade_account_id: String,
    source: Pubkey,    // 用户 MUSD PDA 账户地址
    amount: u64,
    timestamp: i64,   // Unix 秒
}
```

---

## 四、账户初始化：`init_musd_account`

每个 `trade_account_id` 首次铸币前需调用一次，创建用户专属 MUSD PDA token 账户。

```rust
pub fn init_musd_account(
    ctx: Context<InitMusdAccount>,
    trade_account_id: String,
) -> Result<()>
```

**关键设计：**

- PDA seed：`["musd-tradeAccount", trade_account_id]`（与 USDC 账户 `"token-tradeAccount"` 完全独立，不可混用）
- `token::authority = musd_token_account`（PDA 自授权，使 `burn_musd` 可用 `with_signer` 授权）
- `init_if_needed`：重复初始化不报错，幂等安全
- 仅 `MINT_AUTHORITY` 可调用，rent 由平台付

---

## 五、合约文件结构

```
programs/mars-trade-dapp/src/
├── lib.rs                    # 程序入口，注册所有指令
├── constants/mod.rs          # 全局常量
│   ├── OWNER                 # 合约所有者地址
│   ├── MINT_AUTHORITY        # 铸币/销毁权限地址（当前单签，上线切换为多签 PDA）
│   ├── MUSD_MINT             # MUSD mint 地址（⚠️ 当前为占位符）
│   └── MUSD_ACCOUNT_SEED     # "musd-tradeAccount"
├── errors/mod.rs             # 错误码定义
└── musd/
    ├── mod.rs
    ├── init_musd_account.rs  # 初始化用户 MUSD PDA 账户
    ├── mint_to.rs            # 铸造 MUSD + MintEvent
    └── burn_musd.rs          # 销毁 MUSD + BurnEvent
```

---

## 六、合约评审：实现状态

| MRD 要求 | 合约实现状态 | 备注 |
|---------|------------|------|
| mintTo 接口（平台铸币） | ✅ 完整实现 | |
| burn 接口（平台销毁） | ✅ 完整实现 | |
| 用户 MUSD PDA 账户初始化 | ✅ 完整实现 | |
| MintEvent / BurnEvent 事件 | ✅ 实现（无 txHash） | txHash 由链下监听补全 |
| 权限控制（仅 MINT_AUTHORITY） | ✅ 完整实现 | |
| 余额检查（burn 前） | ✅ 完整实现 | |
| MUSD_MINT 填写真实地址 | ❌ 占位符，**阻断上线** | 部署 token 后必须替换 |
| 多签机制（铸币 3/5、销毁 2/3） | ❌ 链上未实现 | 推荐 Squads 协议链下实现 |
| 紧急暂停机制 | ❌ 未实现 | 建议新增 MusdConfig PDA |
| 用户自主 burn（签名授权） | ❌ 仅平台可调 | 视业务需求决定 |

---

## 七、缺口详细说明

### 7.1 🔴 阻断上线：`MUSD_MINT` 是占位符

```rust
pub const MUSD_MINT: &str = "MUSDxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
```

所有 `mint_to`、`burn_musd`、`init_musd_account` 运行时会调用 `.parse::<Pubkey>().unwrap()` panic，交易必定失败。

**修复**：部署 MUSD SPL Token → 获取真实 mint 地址 → 填入常量 → 重新编译部署。

### 7.2 🟡 多签机制（链上层面）

MRD 要求铸币 3/5 多签、销毁 2/3 多签。当前仅校验单一 `MINT_AUTHORITY` 地址。

**推荐方案**：使用 Squads Multisig，将 Squads 多签 PDA 设为 MUSD mint 的 `mint_authority`，通过 Squads 提案达到签名阈值后执行 CPI 调用，合约本身无需大改。

### 7.3 🟡 紧急暂停机制

建议新增 `MusdConfig` PDA，含 `paused: bool`，各指令入口校验：

```rust
#[account]
pub struct MusdConfig {
    pub authority: Pubkey,
    pub paused: bool,
}
// 各指令入口增加
require!(!ctx.accounts.musd_config.paused, ErrorCode::ContractPaused);
```

### 7.4 🟢 事件缺 txHash（链上限制，无需修复）

Solana 合约内无法获取当前 tx signature，属链上固有限制。链下监听服务在解析事件时从交易元数据中读取 `signature` 即可。

---

## 八、安全要求

### 8.1 铸币安全

- **多签控制**：`MINT_AUTHORITY` 采用多签钱包（Squads），铸币需 ≥ 3/5 签名
- **链上确认**：USDC 到账需 ≥ 12 个区块确认，归集需 ≥ 12 个区块确认，方可触发铸币
- **异常检测**：单笔大额、高频转入需人工复核
- **归集安全**：归集地址固定配置，仅授权账户可发起；归集失败/数量不符触发预警并暂停铸币

### 8.2 销毁安全

- **风控审核**：所有出金申请经用户交易历史、资产来源、可疑地址校验
- **多签转账**：热钱包 USDC 转出需 ≥ 2/3 签名（大额 ≥ 3/5 签名）
- **授权有效期**：平台获取的用户授权设置有效期，过期需重新授权

### 8.3 智能合约安全

- 合约需经 ≥ 2 家专业区块链安全公司审计，修复所有高危/中危漏洞
- 建立漏洞应急响应机制，发现漏洞后可快速暂停铸币/销毁功能
- 提供权限回收机制：平台铸币权限出现安全风险时，可快速转移/撤销 mint_authority

---

## 九、测试要求

### 9.1 功能测试

- **铸币流程**：模拟 USDC 转入 → 归集 → 铸币，验证 MUSD 到账与余额更新
- **销毁流程**：模拟提现申请 → burn MUSD → USDC 转账，验证全链路正确
- **权限测试**：非授权地址调用 mint/burn/归集接口应被拒绝
- **归集测试**：不同金额归集的准确性、及时性及失败时的异常处理

### 9.2 异常场景测试
| 场景 | 预期行为 |
|------|---------|
| USDC 到账失败 / 区块确认失败 | 不触发铸币，不重复铸 |
| 合约 mint 失败 | 平台回滚操作，USDC 资产安全 |
| 合约 burn 失败 | 暂停 USDC 转账，避免损失 |
| 归集地址错误 / 归集交易失败 | 触发预警，暂停铸币，异常恢复后处理 |

### 9.3 压力测试

- 1000+ 用户同时转入 USDC：验证铸币 + 归集并发处理能力
- 1000+ 用户同时提交出金：验证销毁处理能力

---

## 十、监控要求

### 10.1 铸币监控

- 实时监控铸币数量、频率、用户分布，超日阈值触发预警
- 监控铸币失败事件，统计失败率，分析原因

### 10.2 销毁监控

- 实时监控销毁数量、频率，超日阈值触发预警
- 监控销毁失败事件

### 10.3 资产监控

- 实时监控平台热钱包/冷钱包 USDC、MUSD 余额，低于预警阈值告警
- 监控 USDC 转账到账情况，对延迟/失败订单跟踪处理

### 10.4 归集监控

- 实时监控归集操作（发起/确认/失败状态），统计归集成功率
- 归集失败或异常触发预警并通知运维
- 监控用户专属 USDC 账户余额，确保无滞留资金，定期核对

### 10.5 事件监控

- 监听合约 `MintEvent` / `BurnEvent`，确保与平台账户数据一致
- 监听 USDC 归集相关链上事件，避免遗漏/重复归集

---

## 十一、上线前 Checklist

- [ ] 部署独立的 MUSD SPL Token mint，获取真实 mint 地址
- [ ] 将 `MUSD_MINT` 常量替换为真实地址，重新编译部署合约
- [ ] 配置 Squads 多签钱包，将 MUSD mint_authority 移交 Squads PDA
- [ ] 更新 `MINT_AUTHORITY` 常量为 Squads 多签 PDA 地址
- [ ] （建议）实现 `MusdConfig` PDA 及紧急暂停机制
- [ ] 在 devnet 完成铸币/销毁端到端测试（含异常场景）
- [ ] 通过 ≥ 2 家安全公司审计，修复所有高危/中危漏洞
- [ ] 配置归集监控、余额预警
- [ ] 配置链上事件监听（MintEvent / BurnEvent）与平台数据核对逻辑

### 2.1 init_musd_account — 初始化用户 MUSD 账户

- **触发时机**：用户首次铸币前，由平台统一调用
- **PDA seed**：`["musd-tradeAccount", trade_account_id]`（与 USDC 账户 seed `"token-tradeAccount"` 完全独立）
- **token authority**：账户自身（PDA 自授权），支持后续 burn 以 `with_signer` 授权
- **权限控制**：`#[access_control]` 校验调用者必须为 `MINT_AUTHORITY`
- **费用**：由平台 `signer` 付 rent，`init_if_needed` 避免重复初始化报错

### 2.2 mint_to — 铸造 MUSD

- **触发时机**：USDC 归集完成（≥12 个区块确认）且通过风控后，平台调用
- **核心逻辑**：
  1. 校验 `amount > 0`
  2. 校验 `musd_mint.key() == MUSD_MINT`（防止传入假 mint）
  3. 校验 `musd_mint.mint_authority` 包含 `mint_authority`（链上 mint 权限一致性）
  4. 调用 `token_interface::mint_to` 铸出等额 MUSD
  5. 发出 `MintEvent`（含 `trade_account_id`、`destination`、`amount`、`timestamp`）
- **权限控制**：`#[access_control]` 校验调用者必须为 `MINT_AUTHORITY`

### 2.3 burn_musd — 销毁 MUSD

- **触发时机**：用户提现申请通过风控后，平台先 burn MUSD，再从热钱包转 USDC 给用户
- **核心逻辑**：
  1. 校验 `amount > 0`
  2. 校验 `musd_token_account.amount >= amount`（余额充足）
  3. 用 PDA 自授权（`with_signer`）调用 `token_interface::burn`
  4. 发出 `BurnEvent`（含 `trade_account_id`、`source`、`amount`、`timestamp`）
- **权限控制**：`#[access_control]` 校验调用者必须为 `MINT_AUTHORITY`

### 2.4 事件体系

| 事件 | 字段 | 说明 |
|------|------|------|
| `MintEvent` | `trade_account_id`、`destination`、`amount`、`timestamp` | 铸币成功后触发 |
| `BurnEvent` | `trade_account_id`、`source`、`amount`、`timestamp` | 销毁成功后触发 |

### 2.5 错误码

| 错误码 | 说明 |
|--------|------|
| `InvalidAmount` | amount ≤ 0 |
| `InsufficientAmount` | 账户余额不足 |
| `Unauthorized` | mint 地址不匹配 |
| `NotOwner` | 调用者非 MINT_AUTHORITY |
| `MusdMintFailed` | 铸币失败（保留） |

```rust
// constants/mod.rs
pub const MUSD_MINT: &str = "MUSDxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
```

**问题**：所有 `mint_to`、`burn_musd`、`init_musd_account` 都会在运行时调用 `.parse::<Pubkey>().unwrap()`，占位符会 panic 导致交易失败。

**修复**：部署 MUSD SPL Token 后，将真实 mint 地址填入此常量，重新编译部署。

---

### 3.2 🟡 多签机制缺失（链上层面）

**MRD 要求**：

- 铸币需 3/5 多签
- 销毁需 2/3 多签（大额 3/5）

**当前状态**：合约只校验单一 `MINT_AUTHORITY` 地址，多签逻辑缺失。

**推荐方案**：使用 [Squads Multisig](https://squads.so/) 协议，将 Squads 多签 PDA 设为 MUSD mint 的 `mint_authority`，链下通过 Squads 发起提案，达到签名阈值后自动执行 CPI 调用 `mint_to` / `burn_musd`。合约本身无需改动大量逻辑。

---

### 3.3 🟡 紧急暂停机制缺失

**MRD 要求**：发现漏洞后可快速暂停铸币/销毁功能。

**当前状态**：合约无 `paused` 状态，无法在不升级合约的情况下暂停。

**修复方案**：在 global config 账户（或单独的 `MusdConfig` PDA）中增加 `paused: bool` 字段，各指令入口校验该标志。

```rust
// 建议新增 MusdConfig 状态账户
#[account]
pub struct MusdConfig {
    pub authority: Pubkey,
    pub paused: bool,
}

// mint_to / burn_musd 入口增加校验
require!(!ctx.accounts.musd_config.paused, ErrorCode::ContractPaused);
```

---

### 3.4 🟡 burn 仅平台可调，与 MRD 描述不符

**MRD 描述**：burn 权限包含"用户本人可调用（需签名授权）"。

**当前状态**：`burn_musd_check` 只允许 `MINT_AUTHORITY` 调用，用户无法自主销毁。

**建议**：若业务上需要用户自主提现，可增加用户签名路径；若提现统一由平台代操作则无需修改。

---

### 3.5 🟢 事件缺少 txHash（链上限制，链下补全）

**MRD 要求**：事件包含"交易哈希"。

**说明**：Solana 合约内无法获取当前交易签名（tx hash），属于链上限制，非合约缺陷。

**处理方式**：链下事件监听服务解析 `MintEvent` / `BurnEvent` 时，从交易元数据中读取 `signature` 并存入数据库，无需合约改动。
| 用户 MUSD PDA 账户初始化 | ✅ 完整实现 | |
| MintEvent / BurnEvent 事件 | ✅ 实现（无 txHash） | 链下补全 |
| 权限控制（仅 MINT_AUTHORITY） | ✅ 完整实现 | |
| 余额检查（burn 前） | ✅ 完整实现 | |
| MUSD_MINT 填写真实地址 | ❌ 占位符，阻断上线 | **部署前必须修复** |
| 多签机制（3/5 / 2/3） | ❌ 链上未实现 | 推荐 Squads 协议链下实现 |
| 紧急暂停机制 | ❌ 未实现 | 建议新增 MusdConfig PDA |
| 用户自主 burn（签名授权） | ❌ 仅平台可调 | 视业务需求决定是否补充 |
