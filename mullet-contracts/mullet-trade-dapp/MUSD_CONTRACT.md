# MUSD 铸币/销毁合约技术规范与部署文档

> 合约路径：`programs/mullet-trade-dapp/src/musd/`  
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
| 铸币地址 | `MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR` |
| mint_authority | 平台多签钱包（当前为单签 `MINT_AUTHORITY`，上线前切换 Squads 多签） |
| 精度 | 6 位小数（与 USDC 一致） |
| 程序 ID | `MULLQnwfpXkBq7vvscZadb7T2M5ToMyEpJMzaBWLq8o` |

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
programs/mullet-trade-dapp/src/
├── lib.rs                    # 程序入口，注册所有指令
├── constants/mod.rs          # 全局常量
│   ├── OWNER                 # 合约所有者地址
│   ├── MINT_AUTHORITY        # 铸币/销毁权限地址（当前单签，上线切换为多签 PDA）
│   ├── MUSD_MINT             # MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR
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
| MUSD_MINT 填写真实地址 | ✅ `MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR` | mainnet token 已创建，合约已重编译 |
| 多签机制（铸币 3/5、销毁 2/3） | ❌ 链上未实现 | 推荐 Squads 协议链下实现 |
| 紧急暂停机制 | ✅ 已实现 | `MusdConfig` PDA，`init_musd_config` + `set_paused` 指令 |
| 用户自主 burn（签名授权） | ❌ 仅平台可调 | 视业务需求决定 |

---

## 七、缺口详细说明

### 7.1 ✅ 已修复：`MUSD_MINT` 已填入真实地址

```rust
pub const MUSD_MINT: &str = "MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR";
```

Mainnet SPL Token 已于 2026-03-20 创建，常量已更新，合约已重编译（282KB，0 errors）。合约已于 2026-03-20 部署到 mainnet，Program ID：`MULLQnwfpXkBq7vvscZadb7T2M5ToMyEpJMzaBWLq8o`。

### 7.2 🟡 多签机制（链上层面）

MRD 要求铸币 3/5 多签、销毁 2/3 多签。当前仅校验单一 `MINT_AUTHORITY` 地址。

**推荐方案**：使用 Squads Multisig，将 Squads 多签 PDA 设为 MUSD mint 的 `mint_authority`，通过 Squads 提案达到签名阈值后执行 CPI 调用，合约本身无需大改。

### 7.3 ✅ 紧急暂停机制（已实现）

已新增 `MusdConfig` PDA（seed: `["musd-config"]`），含 `paused: bool` 字段。`mint_to` 和 `burn_musd` 入口均先校验：

```rust
#[account]
pub struct MusdConfig {
    pub authority: Pubkey,  // 管理员（OWNER）
    pub paused: bool,       // true = 暂停所有铸币/销毁
    pub bump: u8,
}
// mint_to / burn_musd 入口均已添加
require!(!ctx.accounts.musd_config.paused, ErrorCode::ContractPaused);
```

**新增指令**：

- `init_musd_config` — OWNER 初始化全局配置 PDA（只需调用一次）
- `set_paused(paused: bool)` — OWNER 切换暂停状态

**使用流程**：

1. 部署后调用 `init_musd_config` 完成一次性初始化
2. 发现安全风险时调用 `set_paused(true)` 立即阻断铸币/销毁
3. 修复完成后调用 `set_paused(false)` 恢复正常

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

- [x] 部署独立的 MUSD SPL Token mint，获取真实 mint 地址（`MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR`）
- [x] 将 `MUSD_MINT` 常量替换为真实地址，重新编译并部署合约（Program ID：`MULLQnwfpXkBq7vvscZadb7T2M5ToMyEpJMzaBWLq8o`，已于 2026-03-20 部署到 mainnet）
- [ ] 配置 Squads 多签钱包，将 MUSD mint_authority 移交 Squads PDA
- [ ] 更新 `MINT_AUTHORITY` 常量为 Squads 多签 PDA 地址
- [x] （建议）实现 `MusdConfig` PDA 及紧急暂停机制（`init_musd_config` + `set_paused` 指令，mint/burn 入口均已接入暂停检查）
- [x] Backend 铸造/销毁逻辑已接入（2026-03-20）：入金成功后 `mintMusdAfterDeposit`，出金审批通过后 `burnMusd`（见 `backend/src/services/musd.ts`、`deposit-monitor.ts`、`trade-payment.ts`）
  - 需配置 wrangler secret：`wrangler secret put MUSD_AUTHORITY_SECRET_KEY`（JSON byte 数组格式）
- [x] 在 mainnet 完成铸币/销毁端到端测试（含异常场景）（2026-03-20，7/7 通过，详见 §12.5）
- [ ] 通过 ≥ 2 家安全公司审计，修复所有高危/中危漏洞
- [ ] 配置归集监控、余额预警
- [ ] 配置链上事件监听（MintEvent / BurnEvent）与平台数据核对逻辑

---

## 十二、部署记录

### 12.1 MUSD SPL Token 创建（2026-03-20，mainnet）

**第一步：生成 MUSD 靓号 keypair**

```bash
solana-keygen grind --starts-with MUSD:1
# 输出文件：MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR.json
```

**第二步：用靓号 keypair 创建 SPL Token**

```bash
spl-token create-token --decimals 6 MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR.json
```

```
Creating token MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR under program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA
Address:  MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR
Decimals:  6
Signature: 5Rtzx5EEW5AgWP8jgu96j2ie2krciPbyVqrb35briN64Skz5N4khNaKAP6rgXV3h9zV1CG9My4FAT32qQx4VcqNq
```

| 属性 | 值 |
|------|-----|
| Mint 地址 | `MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR` |
| 精度 | 6 |
| 当前 mint_authority | `4AiFD35M6ZmddV9BbG6mKxvABMq8aeqz4usJSsT7c17w` |
| Token Program | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |
| 创建网络 | mainnet-beta |
| Keypair 文件 | `MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR.json`（**妥善保管，勿提交 git**） |

---

### 12.2 MUSD Token Metadata 上传（Pinata IPFS）

Token 创建后默认无名称/符号/Logo，需通过 Pinata 上传 metadata 并注册到链上。

#### 第一步：注册 Pinata 获取 JWT

1. 访问 [https://www.pinata.cloud](https://www.pinata.cloud) 注册免费账号
2. 进入 Dashboard → API Keys → New Key
3. 勾选权限：`pinFileToIPFS`、`pinJSONToIPFS`
4. 复制生成的 **JWT Token**

#### 第二步：执行上传脚本

```bash
cd /Users/jong-un/mullet-projects/mullet-contracts/mullet-trade-dapp

PINATA_JWT=your_jwt_token node upload-musd-metadata.mjs
```

脚本 `upload-musd-metadata.mjs` 会：

1. 上传 `mullet-logo.png` → 得到 Logo IPFS CID
2. 上传 metadata JSON（含 name/symbol/description/image）→ 得到 metadata URI
3. 输出链上注册命令，结果保存到 `musd-metadata-result.json`

**metadata JSON 内容：**
```json
{
  "name": "Mullet USD",
  "symbol": "MUSD",
  "description": "Mullet platform stablecoin, 1:1 pegged to USDC on Solana mainnet.",
  "image": "https://gateway.pinata.cloud/ipfs/<logo_cid>",
  "external_url": "https://mulletfinance.xyz",
  "attributes": [
    { "trait_type": "Type", "value": "Stablecoin" },
    { "trait_type": "Peg", "value": "USDC 1:1" },
    { "trait_type": "Decimals", "value": "6" },
    { "trait_type": "Chain", "value": "Solana" }
  ]
}
```

#### 第三步：注册 Token Metadata 到链上

脚本执行完后会输出如下命令（uri 替换为实际值）：

```bash
spl-token create-metadata \
  MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR \
  --name "Mullet USD" \
  --symbol "MUSD" \
  --uri "https://gateway.pinata.cloud/ipfs/<metadata_cid>"
```

执行后钱包和浏览器（Solscan/Explorer）会显示完整的 Token 名称、符号和 Logo。

| 步骤 | 状态 |
|------|------|
| 注册 Pinata 账号，获取 JWT | ✅ 已完成 |
| 运行 `upload-musd-metadata.mjs` 上传 Logo + metadata | ✅ 已完成 |
| 执行链上 metadata 注册（Metaplex `createV1`） | ✅ 已完成 |

**上传结果：**

| 资产 | CID | URL |
|------|-----|-----|
| Logo（512×512 项目图标） | `QmbGepxGb9QmECpURWuhAdr9zcFXHRpK6g55FqiSDBD7Zb` | `https://gateway.pinata.cloud/ipfs/QmbGepxGb9QmECpURWuhAdr9zcFXHRpK6g55FqiSDBD7Zb` |
| Metadata JSON（当前链上） | `QmfJopNN99hhJbu33AebZaYvXTrpoGmLTGkYarkh11ELmC` | `https://gateway.pinata.cloud/ipfs/QmfJopNN99hhJbu33AebZaYvXTrpoGmLTGkYarkh11ELmC` |

---

### 12.3 合约部署（2026-03-20，mainnet）

> **背景**：首次部署使用默认命令，出现「44 write transactions failed」（Helius RPC rate-limit）。
> 改用 `--with-compute-unit-price` + `--use-rpc` 成功。

```bash
solana program deploy \
  target/deploy/mullet_trade_dapp.so \
  --program-id target/deploy/mullet_trade_dapp-keypair.json \
  --with-compute-unit-price 50000 \
  --max-sign-attempts 100 \
  --use-rpc
```

```
Program Id: MULLQnwfpXkBq7vvscZadb7T2M5ToMyEpJMzaBWLq8o
Signature: 4WUnwAnXhupPBVhx1ZTZ5DLs6eVntczMMVVAbMMKADqPeRst7U6dNyEqBjjKQnuSLZXy2QastcTWqK1g6q92ArUD
```

| 属性 | 值 |
|------|-----|
| Program ID | `MULLQnwfpXkBq7vvscZadb7T2M5ToMyEpJMzaBWLq8o` |
| ProgramData 地址 | `6wJH3XTtGor1G6LVR2tEhMPpYkHmi7EFhyUjtb4W71sk` |
| 部署 Slot | `407627383` |
| 程序大小 | 267,904 bytes（262 KB，优化后）|
| 租金锁仓 | 1.86581592 SOL |
| 升级权限 | `4AiFD35M6ZmddV9BbG6mKxvABMq8aeqz4usJSsT7c17w` |

> **注**：`--use-rpc` 将写入事务通过 RPC 而非 TPU 提交，避免了 Helius TPU 的频率限制；`--with-compute-unit-price 50000` 提升优先级，降低超时概率。

---

### 12.4 MUSD 铸币操作（2026-03-20，mainnet）

铸币前需先为目标钱包创建 MUSD 关联 Token 账户（ATA），再执行铸币。

**第一步：创建 Token 账户**

```bash
spl-token create-account MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR
```

```
Creating account 3YcNxe8BTeCzEsoAAHWQ3tVw4ioS7d1hRFyb7Hrz9tZE
Signature: trXm2GJdZHjnihx6wfi93GbnMLfvDED1qQQSr4AUexMUk4W9FurZ2LhUCyEeLqYa7okQXUYpWQf9HJY5XgdYidi
```

**第二步：铸币**

```bash
spl-token mint MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR <数量>
```

示例（铸造 100 MUSD）：

```bash
spl-token mint MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR 100
```

```
Minting 100 tokens
  Token: MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR
  Recipient: 3YcNxe8BTeCzEsoAAHWQ3tVw4ioS7d1hRFyb7Hrz9tZE
Signature: 4skJBYTB13xY1oT2Edhj2E5bEEsRnB15fKSAtb24CrF87KuXp2a1pfCgpuziQYncaeMWRSyMpreGYprG94k9TTvr
```

| 属性 | 值 |
|------|-----|
| Token 账户 | `3YcNxe8BTeCzEsoAAHWQ3tVw4ioS7d1hRFyb7Hrz9tZE` |
| 持有钱包 | `4AiFD35M6ZmddV9BbG6mKxvABMq8aeqz4usJSsT7c17w` |
| 铸造数量 | 100 MUSD |
| 当前总供应量 | 100 MUSD |

> 注：只有 `mint_authority`（`4AiFD35M6...`）可以铸币。如需向其他地址铸币，在 `spl-token mint` 后追加目标 Token 账户地址作为第三个参数。

---

### 12.5 合约端到端测试（2026-03-20，mainnet）

测试文件：`tests/mullet-trade-dapp.ts`  
运行命令：`anchor test --skip-local-validator --skip-deploy`  
RPC：Helius mainnet（`https://mainnet.helius-rpc.com/...`）  
结果：**7 passing（31s）**

| # | 测试用例 | 结果 | 说明 |
|---|----------|------|------|
| 1 | `init_musd_config` — 初始化全局配置 PDA | ✅ | authority=`4AiFD35M6...`，paused=false |
| 2 | `init_musd_account` — 初始化用户 MUSD PDA 账户（幂等） | ✅ | 账户地址 `82H8EtfCpepCKh7ZLZgXxDLqeLo761fvL9FHog1Q5D63` |
| 3 | `mint_to` — 铸造 1 MUSD，验证余额增加 | ✅ | 余额 0 → 1,000,000（单位 lamports，6 位精度）|
| 4 | `burn_musd` — 销毁 0.5 MUSD，验证余额减少 | ✅ | 余额 1,000,000 → 500,000 |
| 5 | `set_paused(true)` — 暂停后 mint 应返回 `ContractPaused` | ✅ | mint 被正确拒绝 |
| 6 | `set_paused(false)` — 恢复后 mint 正常成功 | ✅ | 余额 500,000 → 1,500,000 |
| 7 | `burn_musd` — 余额不足时返回 `InsufficientAmount` | ✅ | 尝试销毁 1,500,001，当前余额 1,500,000 |

**关键 PDAs：**

| 账户 | 地址 |
|------|------|
| MusdConfig PDA | `4xyGmQezgkpfEiAd3J5FfVccTxvSyxa8UkNhKVAWiCV9` |
| MUSD Token Account PDA（测试用） | `82H8EtfCpepCKh7ZLZgXxDLqeLo761fvL9FHog1Q5D63` |
