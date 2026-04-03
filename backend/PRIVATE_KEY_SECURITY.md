# Mullet 私钥安全管理方案（AWS Nitro Enclave + KMS）

> **核心原则**：用户不持有任何私钥碎片。所有碎片由平台通过 Nitro Enclave + KMS 架构统一管控，并通过私钥碎片定期更新机制，防范私钥泄露、篡改、丢失等风险。

---

## 一、概述

### 1.1 目的

为 Mullet 构建完全自主可控的 AWS 云原生私钥安全管理体系，以 **AWS Nitro Enclave** 作为私钥碎片的唯一可信执行环境（TEE），以 **AWS KMS** 负责密钥加密与 TRON/EVM 签名，链上签名权不依赖任何第三方托管服务，保障：

- **用户钱包（Solana）**：2/3 阈值签名（Shamir 秘密共享），ed25519 签名在 Enclave 内自主执行
- **平台大额提现热钱包**：3/5 阈值签名，3 人 MFA 复核
- **TRON/EVM 链**：KMS secp256k1 直签，私钥不离开 KMS HSM

> **Phase 1 过渡**：当前阶段（Cloudflare Workers + Privy 托管 MPC）作为上线快速路径，链上签名权暂由 Privy 平台托管。Phase N 目标为完全迁移至 AWS 自管，消除对第三方密钥托管的依赖。

### 1.2 适用范围

适用于 Mullet 平台所有与私钥相关的全流程操作，包括用户 Solana 钱包、平台大额提现热钱包的私钥生成、分片、存储、加密、签名验证、备份恢复、定期更新、销毁等环节；覆盖技术开发、运维管理、安全审计、权限管控等所有相关岗位。

### 1.3 实现阶段说明

本文档同时描述**当前实现（Phase 1）**与**目标安全架构（Phase N）**，两者须区分：

| 阶段 | 状态 | 签名方 | 审批机制 | 部署环境 |
|------|------|--------|----------|----------|
| **Phase 1（当前）** | ✅ 已上线 | Privy 托管 MPC（ed25519 / secp256k1，第三方托管） | 单人审批即结算 | Cloudflare Workers（无状态 serverless）|
| **Phase N（目标）** | 🔄 规划中 | Nitro Enclave 自管（ed25519 Solana 在 Enclave 内执行）+ KMS（TRON/EVM secp256k1 直签），Privy 完全退出密钥层 | 3/5 多签 + MFA 全程复核 | AWS EC2 + Nitro Enclave 集群 |

> 文档中标注 **【目标架构】** 的部分描述 Phase N 规划；标注 **【当前实现】** 的描述 Phase 1 现状；未标注内容对两阶段均适用。

### 1.4 Phase 1 → Phase N 迁移规划

迁移核心挑战：Privy 托管的用户 Solana 钱包地址与 Phase N Enclave 自管钱包地址**不同**，迁移会导致用户链上地址发生变化。

| 迁移项 | 说明 | 关键决策 |
|--------|------|----------|
| **用户 Solana 钱包** | Privy 持有 ed25519 私钥；Phase N 由 Mullet Enclave 重新生成独立密钥对，链上地址变更 | 须提前通知用户，由 Mullet 代为将旧地址资产转移至新地址，迁移窗口期内双地址并行支持充值 |
| **TRON/EVM 钱包** | Phase 1 已使用 KMS secp256k1 签名，地址即 KMS 公钥对应地址；Phase N 继续使用同一 KMS 密钥 | 地址**不变**，天然平滑过渡，无需链上迁移 |
| **存储层** | Cloudflare D1 → AWS RDS (PostgreSQL)；Cloudflare R2 → AWS S3 | 须双写过渡期（≥ 14 天），确保历史记录可查，迁移完成后 D1/R2 保留只读 30 天 |
| **签名服务** | Cloudflare Workers → AWS EC2 + API Gateway | 灰度切流（5% → 20% → 50% → 100%）；Days 0-7 保留降级回退能力 |

> **⚠️ 用户钱包地址变更是迁移的最大风险**。迁移前须制定完整的用户通知方案、资产转移预案、旧地址过渡期支持（建议 ≥ 90 天），并经超级管理员与合规团队审批后方可执行。

---

## 二、核心安全架构（Nitro Enclave + KMS）

### 2.1 架构层级

| 层级 | 组件 | 职责 |
|------|------|------|
| 钱包层 | Phase 1：Privy MPC（外部托管，临时方案）／Phase N：AWS Nitro Enclave 自管 MPC | Phase 1：签名权委托 Privy；Phase N：ed25519 密钥在 Enclave 内自主生成与签名，Privy 退出密钥层，平台完全自控 |
| 隔离计算层 **【目标架构】** | AWS Nitro Enclave | 私钥碎片唯一可信执行环境（TEE），与 EC2 主机内核完全隔离；Phase 1 不含此层，由 Privy 托管替代 |
| 密钥管理层 | AWS KMS（secp256k1 + AES 加密密钥） | TRON/EVM 链：KMS secp256k1 直签（私钥不离开 HSM）；Solana 链：KMS 不支持 ed25519，Nitro Enclave 内代码完成签名，KMS 只负责加密 ed25519 碎片静态存储（key wrapping）|
| 存储层 **【目标架构】** | AWS RDS 加密版 + S3 加密存储桶 | 碎片经 KMS 加密后持久化（AES-256 + 字段级加密）；S3 跨区域备份（SSE-KMS）；Phase 1 使用 Cloudflare D1 |
| 访问控制层 | IAM + MFA + IP 白名单 | 精细化权限管理，全程留存不可篡改操作日志 |

### 2.2 核心架构图

```
【Phase N 目标架构】

用户端
 │  交易发起 / 身份验证（不接触、不持有任何私钥碎片）
 ▼
业务服务层（EC2 父进程 + API Gateway）
 │  接收签名请求，转发至 Enclave（vsock 本地套接字）
 ▼                                          ⚠️ 无直接网络出口
AWS Nitro Enclave 集群（跨可用区，每个 Enclave 仅存 1 碎片）
 │  碎片仅在此以明文存在，出 Enclave 后立即加密
 │  [ed25519 Shamir 阈值签名在此执行]
 │
 │  KMS 通信（无直接网络，需代理）：
 │  Enclave ──vsock──→ 父 EC2 代理进程 ──→ AWS KMS
 │                     （携带 Enclave Attestation Token）
 │                     KMS 校验 PCR 值，仅允许授权 Enclave 触发
 │                     解密结果用 Enclave 公钥二次包装，父 EC2 无法读取
 │
 ├─ ed25519 碎片加密存储  ──→ AWS KMS AES key wrapping
 ├─ TRON/EVM 交易签名    ──→ AWS KMS secp256k1 直签（私钥不离 HSM）
 └─ Solana 交易签名      ──→ Enclave 内 ed25519 阈值签名，广播至 Solana 链
                                      │
                              ┌───────┴───────┐
                              ▼               ▼
                     AWS RDS 加密版      AWS KMS（ap-east-1）
                     （字段级 + TDE）    key wrapping / secp256k1
                      每日加密备份
                              │
                              ▼
                     AWS S3 加密存储桶
                     （SSE-KMS，跨区域备份）

审计人员  ──→ CloudTrail / CloudWatch 日志审计（只读，无碎片访问权限）
安全运维  ──→ 权限审批 / 更新操作（MFA 验证，操作留存日志）
```

> **架构说明**：以上架构图为 **Phase N 目标状态**。Phase 1 当前实现采用 Cloudflare Workers（无状态 serverless）+ Privy 托管 MPC，不含自建 Nitro Enclave 集群；私钥碎片的生成、存储与签名均委托 Privy 平台托管，KMS 负责 TRON/EVM 签名及审计层，Solana 签名由 Privy ed25519 直接完成。
>
> **架构原则**（两阶段共同）：用户仅发起交易与身份验证，全程不接触私钥碎片；持久化存储与备份均采用加密方式，实现"隔离计算 + 加密存储 + 定期更新"全链路安全防护。

---

## 三、核心组件安全配置

### 3.1 钱包签名层（Phase 1：Privy 托管 MPC；Phase N：Enclave 自管）

#### 3.1.1 私钥分片生成规则

遵循 Shamir 秘密共享算法，单个碎片无法还原完整私钥：

| 钱包类型 | 碎片数 | 阈值 | 生成环境 | 用户是否持有碎片 |
|----------|--------|------|----------|-----------------|
| 用户钱包 | 3 | 2/3 | Privy 托管 MPC 在其安全基础设施内自动生成（Phase 1）；Phase N 目标：Nitro Enclave 内生成 | ❌ 不持有 |
| 平台热钱包 | 5 | 3/5 | 离线环境生成，全程录像，参与人员签署保密协议 | ❌ 不持有 |

#### 3.1.2 碎片分配与绑定（Phase N 目标架构；Phase 1 由 Privy 全托管）

- **用户钱包（3 碎片）**：【Phase N】分别绑定至 3 个独立 Nitro Enclave 实例，部署于不同 AWS 可用区，每个 Enclave 仅存 1 个碎片，实现跨区域冗余；【Phase 1】碎片存储在 Privy 安全基础设施内，平台通过 Privy API 调用
- **平台热钱包（5 碎片）**：【Phase N】3 个碎片绑定不同 Enclave 实例 + 2 个碎片存储于物理隔离的离线加密硬件，实现"云环境 + 离线环境"双重冗余

**离线硬件碎片管理规程（Phase N 热钱包 2 个离线碎片）**：

| 规程项 | 要求 |
|--------|------|
| 设备类型 | FIPS 140-2 Level 3 认证的 HSM 或加密 U 盘，共 2 份，分存于两处独立地点 |
| 保管方式 | 分别由 2 名不同安全运维人员贴身保管，单人无法单独取用，须双人同时在场 |
| 存放地点 | 公司保险柜（无网络连接），设备不得带离公司办公场所 |
| 取用流程 | 超级管理员书面审批 → 双人同时在场取出 → 使用登记签名 → 使用完毕当场归还并记录 |
| 90 天更新 | 双人协同将设备接入气隙（Air-gap）隔离机器 → 写入新碎片 → 覆盖销毁旧碎片 → 设备归还入库 → 全程录像留存 |
| 损坏/丢失 | 立即升级为紧急（P1）安全事件：冻结热钱包 → 使用剩余在线碎片重新生成全套碎片 → 写入新设备 → 全程审计记录 |

#### 3.1.3 签名验证流程

**用户小额交易 / CFD 确认（Phase 1 当前实现）**：

```
用户身份验证（账号密码 / Privy 嵌入式钱包）
  → 调用 Privy API
  → Privy 托管 MPC 完成 ed25519 签名
  → Privy signAndSendTransaction 直接广播至 Solana 链
```

**用户小额交易 / CFD 确认（Phase N 目标架构）**：

```
用户身份验证（账号密码 + MFA）
  → 系统调度 2 个关联 Nitro Enclave（2/3 阈值）
  → 每个 Enclave 调用 KMS AES 解密自持密文碎片（key unwrapping）
  → Enclave 集群完成 ed25519 阈值签名 [Solana]
     / 调用 KMS secp256k1 直签 [TRON/EVM]
  → 签名完成后立即清除 Enclave 内存明文
  → 广播至链
```

**平台大额提现（Phase 1 当前实现）**：

```
授权运维人员通过系统发起审批
  → 单人审批通过即触发结算
  → 调用 Privy API 完成签名并广播
```

**平台大额提现（Phase N 目标架构，≥ 10,000 USDC）**：

```
3 名授权运维人员各自独立通过 MFA 验证
  → 系统调度 3 个在线 Enclave（3/5 阈值）
  → 每个 Enclave 调用 KMS AES 解密持有的密文碎片
  → Enclave 集群完成 ed25519 阈值签名 [Solana]
     / 调用 KMS secp256k1 直签 [TRON/EVM]
  → KMS CloudTrail 记录签名操作，三方审批日志与签名结果绑定存档
  → 广播至链
```

> **关键（Phase N）**：签名计算仅在 Enclave 内执行，明文碎片仅存在于 Enclave 内存中，签名完成后立即清除，不泄露至 EC2 主机、网络或任何外部存储介质。Privy 在 Phase N 中完全退出密钥链路，不持有任何密钥材料。

#### 3.1.4 私钥碎片定期更新

| 钱包类型 | 更新周期 | 提前提醒 |
|----------|----------|----------|
| 用户钱包 | 每 180 天 | 提前 30 天系统自动提醒 |
| 平台热钱包 | 每 90 天 | 提前 30 天系统自动提醒 |

> 周期调整需经超级管理员审批并留存调整记录。更新过程全程自动化，用户无感知，不影响正常交易。

更新完整流程：

```
系统自动触发更新提醒
  → 安全运维人员发起更新请求
  → 超级管理员审批
  → Privy MPC 在 Enclave 内生成新碎片（Phase 1：Privy 控制台；Phase N：Enclave 内自主生成）
  → Enclave 调用 KMS 加密新碎片
  → 新碎片存入 RDS 加密版
  → 旧碎片覆盖写入彻底删除（确保无法恢复）
  → 同步更新 S3 备份
  → 运维人员验证新碎片可用性
  → 加密日志留存（≥ 1 年）
```

#### 3.1.5 安全交互配置

- 所有交互采用 TLS 1.3 加密传输，数据进行 SHA-256 哈希校验
- 关闭所有明文日志输出，私钥/碎片相关交互记录加密存储，留存 ≥ 1 年

---

### 3.2 AWS Nitro Enclave（核心隔离层）**【目标架构 Phase N】**

#### 3.2.1 部署与隔离策略

| 配置项 | 规范 |
|--------|------|
| 实例类型 | AWS Nitro Enclave，独立虚拟机，与 EC2 主机内核/内存/存储完全隔离，**无独立网络接口**、无文件系统、无外部访问入口 |
| 部署架构 | 用户钱包碎片：3 个 Enclave 集群（跨 AWS 可用区）；热钱包碎片：3 个 Enclave 实例 + 2 个离线加密硬件 |
| 镜像安全 | 最小化无依赖构建，仅含核心代码；镜像哈希值提前固化，启动前完整性校验 |
| KMS 通信 | Enclave 无网络出口，通过 vsock 套接字与父 EC2 上的代理进程通信；代理进程携带 Enclave Attestation Token 向 KMS 发起请求；KMS 用 Enclave 临时公钥包装响应，仅 Enclave 可解密 |

#### 3.2.2 碎片存储与内存安全

- **存储规则**：私钥碎片仅在 Enclave 内以明文存于内存，不本地持久化；如需持久化必须经 KMS 加密后存入 RDS
- **内存防护**：硬件级内存加密，明文碎片仅在 CPU 缓存中临时存在（防 memory dump / 侧信道攻击）；重启后内存数据自动清零
- **访问控制**：仅父 EC2 代理进程（通过 vsock 本地套接字）可向 Enclave 传递请求；Enclave 无任何对外网络端口，无法被直接访问
- **KMS 通信代理**：Enclave 本身无网络接口，调用 KMS 须经由父 EC2 代理进程转发；父 EC2 携带 Enclave Attestation Token（含 PCR 哈希值）发起 KMS 请求；KMS 校验 PCR 值后，将加密结果用 Enclave 的临时公钥二次包装返回，父 EC2 无法解密，明文仅在 Enclave 内存中短暂可见
- **vsock 代理进程安全加固**：父 EC2 上的代理进程须做以下防篡改处理：
  - 以最小权限独立系统账号运行（无 root 权限），由 systemd 守护，崩溃后自动重启
  - 代理进程二进制文件加入完整性校验白名单，被篡改则拒绝启动
  - Attestation Token 由 Enclave 内 `/dev/nsm` 设备签发，有效期 ≤ 60 秒，过期须重新获取，防止重放攻击
  - 代理进程所用 AWS 凭证通过 **EC2 Instance Profile**（IAM Role）动态获取，禁止硬编码或使用长期 Access Key，凭证自动 15 分钟轮换

#### 3.2.3 碎片更新与销毁管控

- **更新管控**：仅 Enclave 内授权进程可执行更新，更新前需通过 KMS 密钥验证；更新完成后自动清除内存中旧碎片
- **销毁机制**：用户注销或钱包废弃时，Enclave 清除内存碎片 → KMS 删除对应密钥 → RDS 覆盖写入删除 → 同步删除 S3 备份旧碎片；全过程留存不可篡改日志

#### 3.2.4 异常防护

启用 Enclave 完整性监测，发现镜像篡改/内存异常/越权访问时：**立即自动重启 + 内存清零 + 触发安全告警**；配置 CPU/内存资源隔离，防范资源耗尽攻击。

#### 3.2.5 PCR 值管理与 Enclave 崩溃恢复

**PCR 值管理**：Enclave 镜像每次更新后将生成新的 PCR0/PCR1/PCR2 哈希值，须同步更新 KMS 密钥策略：

1. 在测试环境执行 `nitro-cli build-enclave`，记录新镜像的 PCR 哈希值
2. **先更新 KMS 策略**，将新 PCR 值加入白名单（保留旧 PCR 值 1 个版本周期作为回滚保障）：

```json
"Condition": {
  "StringEqualsIgnoreCase": {
    "kms:RecipientAttestation:PCR0": "<new-pcr0-sha384-hash>",
    "kms:RecipientAttestation:PCR1": "<new-pcr1-sha384-hash>"
  }
}
```

3. 部署新 Enclave 镜像，验证 KMS key unwrapping 正常
4. 旧 PCR 白名单保留 7 天后从 KMS 策略中移除
5. PCR 值变更须经超级管理员审批，新旧 PCR 值与审批记录留存 ≥ 1 年

**Enclave 崩溃恢复流程**（Enclave 重启后内存清零，须重新从 RDS 加载密文碎片）：

```
① 父 EC2 进程检测到 Enclave 心跳超时（> 30s）→ 自动触发 nitro-cli run-enclave 重启
② Enclave 启动后通过 vsock 向父进程发送"就绪"握手信号
③ 父进程下发"初始化"指令，携带本实例须加载的碎片 ID 列表
④ Enclave 通过 vsock → 父 EC2 代理进程 → RDS 读取本实例对应的密文碎片（IAM 认证，Enclave 无直接网络出口，RDS 访问同样须经代理转发）
⑤ Enclave 通过 vsock → 父 EC2 代理 → KMS 完成 key unwrapping（附 Attestation Token）
⑥ 明文碎片加载至 Enclave 内存，返回"碎片就绪"，恢复正常签名服务
⑦ 崩溃与恢复全程记录至 CloudWatch；5 分钟内连续崩溃 ≥ 3 次则升级为 P1 安全事件
```

---

### 3.3 AWS KMS（密钥与签名核心）

**当前生产配置**：

```
AWS 区域:     ap-east-1（亚太 - 香港）
KMS Key ARN:  arn:aws:kms:ap-east-1:<AWS_ACCOUNT_ID>:key/<KMS_KEY_UUID>
签名规格:     ECC_SECG_P256K1（secp256k1，兼容 Ethereum/TRON）
```

#### 3.3.1 密钥管理策略

| 密钥类型 | 用途 | 轮换策略 |
|----------|------|----------|
| 加密密钥（AES-256，key wrapping） | 加密 ed25519 碎片静态存储 | 每 90 天自动轮换（不影响链上地址）|
| TRON/EVM 签名密钥（secp256k1） | KMS 直接签名 TRON/EVM 交易 | **不自动轮换**——该密钥公钥决定 TRON/EVM 链上地址，轮换 = 更换钱包地址 = 须迁移链上资产；须作为计划性"钱包迁移"操作，经超级管理员审批 + 链上资产转移完成后方可更换 |
| 更新临时密钥 | 碎片更新过程临时加密 | 更新完成后立即销毁 |

> 密钥材料仅存储于 KMS HSM 内，永不导出；加密密钥轮换自动执行；签名密钥变更须走专项审批和链上迁移流程。

**KMS secp256k1 签名密钥更换（计划性钱包迁移）操作流程**：

| 步骤 | 操作 | 负责方 |
|------|------|--------|
| ① 评估发起 | 安全团队评估轮换必要性（密钥泄露风险 / 安全策略更新），提交书面申请 | 安全运维 |
| ② 审批 | 超级管理员书面审批，出具批准记录 | 超级管理员 |
| ③ 新密钥创建 | 在 KMS 创建新 ECC_SECG_P256K1 密钥，导出公钥，计算新 TRON/EVM 链上地址 | 安全运维 |
| ④ 资产清单 | 统计旧热钱包地址下全部链上资产（TRON TRX / TRC-20 / EVM ETH / ERC-20） | 安全运维 + 审计 |
| ⑤ 用户通知 | 公告旧热钱包停用时间线（建议提前 30 天），引导更新充值地址 | 运营 |
| ⑥ 资产迁移 | 使用旧 KMS 密钥签名，将全部资产转移至新热钱包地址；双人复核余额归零 | 安全运维（双人） |
| ⑦ 系统切换 | 更新系统配置中的热钱包地址和 KMS 密钥 ARN；灰度验证签名与广播正常 | 技术团队 |
| ⑧ 旧密钥停用 | 旧地址监控 30 天（防误充），到期后在 KMS 中**禁用**旧密钥；90 天后**彻底销毁** | 安全运维 |
| ⑨ 审计归档 | 全流程操作记录留存 ≥ 3 年 | 审计人员 |

#### 3.3.2 加密与签名流程

- **碎片加密（静态存储）**：Enclave 生成 ed25519 碎片 → 调用 KMS AES 加密（key wrapping）→ 返回密文碎片 → 存入 RDS；KMS 不接触明文碎片，仅提供加密服务
- **TRON/EVM 交易签名**：接收请求 → 调用 KMS ECC_SECG_P256K1 签名接口 → KMS HSM 内部完成签名，私钥不离开 HSM → 返回签名结果 → 广播至 TRON/EVM 链
- **Solana 交易签名（KMS 不支持 ed25519）**：从 RDS 读取密文碎片 → Enclave 调用 KMS AES 解密（key unwrapping）→ 明文碎片临时存于 Enclave 内存 → Enclave 内算法完成 ed25519 Shamir 阈值签名 → 签名完成后立即清除内存明文 → 广播至 Solana 链
- **权限验证**：KMS 仅响应授权 IAM 角色请求，每次调用通过 IAM 策略 + Enclave PCR Attestation 双重验证调用方身份

#### 3.3.3 碎片更新协同

更新过程中 KMS 为新碎片生成临时加密密钥，加密完成后立即销毁临时密钥；旧密钥标记"废弃"，90 天后彻底销毁；KMS 操作日志与 Enclave/RDS 日志联动，形成完整审计链条。

#### 3.3.4 审计与告警

启用 KMS CloudTrail 审计，记录所有密钥操作（生成、轮换、加密、签名、销毁），日志加密留存 ≥ 1 年；未授权访问/密钥异常使用/签名频率异常时自动触发邮件+短信告警。

---

### 3.4 AWS RDS + S3（加密存储层）**【目标架构 Phase N；Phase 1 使用 Cloudflare D1/R2】**

#### 3.4.1 RDS 加密存储

- **加密方式**：PostgreSQL 加密版，TDE（AES-256）+ 字段级加密，碎片字段单独加密，密钥由 KMS 统一管理
- **网络隔离**：部署于专用 VPC，与公网隔离，仅允许 Nitro Enclave 与授权系统服务访问，IP 白名单 + IAM 身份验证
- **安全加固**：关闭不必要端口，定期更新版本及安全补丁，启用数据库防火墙

#### 3.4.2 S3 备份

- **备份策略**：每日凌晨自动对 RDS 加密备份，SSE-KMS 加密，存储于跨区域 S3 存储桶
- **备份验证**：每季度执行恢复测试；碎片更新后同步更新备份并彻底删除旧碎片备份
- **权限管控**：仅审计人员与授权运维可查看备份状态，无下载/修改权限

---

## 四、私钥全生命周期安全管理

### 4.1 全生命周期概览

| 阶段 | 关键措施 |
|------|----------|
| **生成** | Enclave 内生成，NIST SP 800-90A 随机数，生成后立即分片，不记录/不传输完整私钥 |
| **存储** | 明文碎片仅在 Enclave 内存中存在；持久化必须经 KMS 加密；严禁多碎片同 Enclave 存储 |
| **使用** | 签名仅在 Enclave 内执行，完成后立即清除明文碎片；大额提现需 3 人 MFA + 双人复核 |
| **更新** | 自动周期触发（提前 30 天提醒），超级管理员审批，旧碎片覆盖写入销毁，用户无感知 |
| **备份恢复** | 仅授权运维可发起，经多权限审批，恢复全程加密，完成后删除临时文件 |
| **销毁** | 用户注销 → Enclave 清零内存 → KMS 删除密钥 → RDS + S3 覆盖写入删除 → 日志留存 |

### 4.2 私钥生成安全

- **用户钱包（Phase 1）**：用户注册时由 Privy 平台在其托管基础设施内生成 Solana ed25519 密钥，签名权委托 Privy
- **用户钱包（Phase N）**：用户注册时由 Mullet 自有 Nitro Enclave 内部生成 ed25519 密钥对，NIST SP 800-90A 随机数，生成后立即 Shamir 2/3 分片；每片经 KMS AES key wrapping 加密后分存不同 Enclave 绑定的 RDS 实例，明文仅在 Enclave 内存中短暂存在，不记录/不传输完整私钥
- **平台热钱包（Phase N）**：在气隙（Air-gap）隔离环境内由 Enclave 生成 ed25519 密钥并 3/5 分片，全程录像，参与人员签署保密协议；3 片存 Enclave 实例，2 片写入离线 HSM，无任何明文留存

### 4.3 私钥存储安全

- 用户不持有、不管理任何私钥碎片，所有碎片由平台通过 Nitro Enclave + KMS + RDS 架构统一管控
- **禁止**：明文碎片存于日志/配置文件/代码；多碎片存于同一 Enclave 或 RDS 实例；向用户泄露任何碎片信息

### 4.4 私钥使用安全

- **用户交易（Phase 1 当前）**：用户仅需完成身份验证，Privy 托管 MPC 自动完成 ed25519 签名并广播至 Solana 链
- **用户交易（Phase N 目标）**：用户完成身份验证，Enclave 自动调度碎片完成 2/3 阈值签名，签名后立即清除内存明文碎片
- **大额提现（Phase 1 当前）**：单人审批制，审批通过后系统自动触发 Privy 签名广播
- **大额提现（Phase N 目标，≥ 10,000 USDC）**：3 名授权运维 MFA 验证，3/5 阈值签名，KMS CloudTrail 审计记录，签名过程需双人复核
- **禁止**：非安全环境执行签名；未授权人员参与签名流程；泄露签名操作细节

### 4.5 私钥碎片定期更新

#### 更新规则

| 钱包类型 | 更新周期 | 触发方式 | 审批要求 |
|----------|----------|----------|----------|
| 用户钱包 | 每 180 天 | 到期前 30 天系统自动提醒 | 超级管理员审批 |
| 平台热钱包 | 每 90 天 | 到期前 30 天系统自动提醒 | 超级管理员审批 |

#### 更新流程

> **Phase 1 当前**：私钥碎片由 Privy 全托管，更新操作通过 Privy 控制台 / API 发起，碎片轮换安全性由 Privy 平台负责。以下流程为 **Phase N 目标架构**。

```
① 发起更新  — 安全运维核对碎片状态，提交更新请求，系统校验合法性
      ↓
② 审批通过  — 超级管理员审核，确认无安全风险后批准
      ↓
③ 新碎片生成 — Phase 1：通过 Privy 控制台 / API 发起轮换；Phase N：Nitro Enclave 内自主生成新 ed25519 碎片，遵循原 2/3 或 3/5 分片规则
      ↓
④ 加密存储  — Enclave 调用 KMS 加密新碎片，密文存入 RDS 加密版
      ↓
⑤ 备份更新  — 同步更新 S3 备份，确保备份与存储一致
      ↓
⑥ 旧碎片销毁 — Enclave 清除内存旧碎片，RDS + S3 覆盖写入删除，KMS 标记旧密钥"废弃"
      ↓
⑦ 验证测试  — 运维人员验证新碎片签名功能可用，不影响正常交易
      ↓
⑧ 日志留存  — 全流程操作记录加密留存（≥ 1 年），便于审计追溯
```

> **原子性保障**（步骤 ④-⑥）：三步须作为整体执行，任一失败立即暂停并触发安全告警：
> - **④ 失败**：新碎片未持久化，丢弃回滚，旧碎片继续有效，从 ③ 重新发起
> - **⑤ 失败**：新碎片已存入 RDS 但备份未同步，标记"备份缺失"告警，待修复后单独补执行备份，旧碎片仍可用
> - **⑥ 失败**：进入"双碎片窗口"高风险状态，立即冻结新碎片写入，人工介入确认可用性后再执行销毁；所有状态变更留存日志 ≥ 1 年

#### 异常处理

- **更新失败**（加密失败/存储失败/旧碎片销毁失败）：立即暂停更新，触发安全告警，运维排查后重新发起；期间启用备用碎片保障交易正常
- **密钥不匹配**：KMS 自动回滚操作，重新生成加密密钥

### 4.6 备份与恢复安全

- **备份管理**：RDS 每日自动加密备份至 S3 跨区域存储桶，备份密钥与碎片加密密钥分离管理
- **恢复流程**：仅授权运维发起恢复请求，经多权限审批；恢复全程加密，验证可用性后删除临时文件
- **禁止**：未审批擅自恢复；恢复后明文碎片存于任何可联网设备；泄露恢复流程细节

### 4.7 私钥销毁安全

- **用户钱包销毁**：注销账号时 → Enclave 清零内存碎片 → KMS 删除加密密钥 → RDS + S3 覆盖写入删除 → 系统标记钱包地址无效
- **平台热钱包销毁**：安全团队发起申请，多权限审批后销毁全部碎片与 KMS 密钥，全程录像，留存完整销毁记录

---

## 五、权限管理与访问控制

### 5.1 权限分级

| 角色 | 主要权限 | 禁止操作 |
|------|----------|----------|
| **超级管理员** | 审批密钥轮换、碎片更新、私钥销毁 | 碎片读取、签名执行、更新操作 |
| **安全运维人员** | 发起碎片更新请求、执行备份恢复、参与大额提现签名复核 | 碎片下载/修改、密钥管理、审批 |
| **系统服务账号** | 调用 Enclave、发起 KMS 签名请求、访问 RDS 读碎片（系统自动执行） | 任何人工操作 |
| **审计人员** | 查看所有私钥相关操作日志（含碎片更新日志） | 任何碎片访问与操作 |
| **用户** | 平台账号操作、交易发起、身份验证 | 任何私钥碎片相关访问与操作 |

### 5.2 访问控制措施

- **MFA**：超级管理员与安全运维人员必须启用（密码 + 硬件令牌/手机验证码）
- **IP 白名单**：仅平台内部服务器 IP 与授权运维 IP 可访问 Enclave/KMS/RDS，禁止任何外部 IP
- **操作日志**：所有私钥相关操作记录不可篡改日志，加密留存 ≥ 1 年，支持审计追溯
- **权限审核**：每月审核清理无效账号/超额权限；每季度权限轮岗，降低内部泄露风险

---

## 六、安全监测与应急响应

### 6.1 安全监测机制

- **实时监测**（AWS CloudWatch）：未授权访问、内存异常、碎片更新失败、签名频率异常
- **告警配置**：异常事件发生后 10 分钟内触发邮件 + 短信 + 平台内部通知
- **定期检测**：每周漏洞扫描 / 每月安全评估 / 每季度渗透测试

### 6.2 应急处置流程

```
① 事件发现 — 监测系统或运维人员发现私钥泄露/碎片篡改/更新异常后，立即停止相关操作，保护现场
② 上报评估 — 10 分钟内上报安全负责人，评估事件等级（一般/紧急/重大），确定处置优先级
③ 分级处置 — 见下表
④ 复盘优化 — 处置完成后安全团队复盘原因，优化管理与更新流程，强化防护
⑤ 事件归档 — 处置过程、结果及复盘报告归档，留存 ≥ 3 年
```

### 6.3 应急分级处置

| 等级 | 场景示例 | 处置措施 |
|------|----------|----------|
| 一般 | 单碎片丢失、更新小故障 | 备份恢复碎片，修复更新流程，用户无感知 |
| 紧急 | 多碎片异常、签名不可用 | 冻结相关钱包，重新生成碎片与 KMS 密钥，排查异常源头，完成修复后恢复交易 |
| 重大 | 碎片大规模泄露/恶意篡改 | 暂停所有交易，全面排查漏洞，上报监管部门，通知用户，启动合规整改 |

---

## 七、合规与审计

### 7.1 合规要求

- **技术合规**：符合 Solana 链安全规范及 AWS 云安全最佳实践，核心组件（Nitro Enclave/KMS/RDS）符合 ISO 27001、SOC 2 认证要求
- **监管合规**：满足《网络安全法》《数据安全法》《个人信息保护法》等法律法规要求；大额提现签名、碎片更新留存完整记录，满足金融监管审计要求

### 7.2 审计要求

- **内部审计**：每月由内部审计人员对私钥管理、碎片更新、权限管控等进行审计，形成报告，发现问题立即整改
- **外部审计**：每年委托第三方安全机构全面审计，出具报告，根据意见优化方案

---

## 八、人员安全管理

1. **岗前培训**：所有涉及私钥操作、碎片更新的人员必须参加安全培训，考核通过后方可上岗
2. **保密协议**：上岗前签署保密协议，禁止泄露私钥、碎片、更新流程及其他敏感信息
3. **定期培训**：每季度组织安全知识更新培训，跟进 AWS 功能升级、行业安全趋势及监管要求
4. **离岗管理**：离岗时立即注销所有相关权限，收回办公设备，签署离岗保密承诺

---

## 九、方案迭代与优化

1. **定期评估**：每半年评估方案有效性，结合行业趋势、监管要求及业务发展优化内容
2. **技术升级**：跟进 AWS Nitro Enclave/KMS 功能更新，及时升级安全防护能力
3. **流程优化**：根据审计结果与应急处理经验，简化碎片更新流程，强化关键环节管控
4. **方案更新**：行业标准/监管要求变化时及时修订，修订后需经超级管理员审批生效

> 本方案自发布之日起生效。与行业标准或监管要求冲突时，以更高标准为准。本方案由 Mullet 平台安全团队负责解释与维护。

---

## 十、技术实现参考

### 10.1 支持的签名模式（Phase 1：Cloudflare Workers + wrangler 体系）

| 模式 | 说明 |
|------|------|
| `single` | 单签名（当前默认），仅使用一个签名者 |
| `multi` | 多签名，所有启用的签名者都必须签名 |
| `threshold` | 门限签名，达到指定权重即可 |

### 10.2 Wrangler 配置（Phase 1 专属，Phase N 迁移至 AWS 后不适用）

```toml
[vars]
# AWS KMS Configuration
AWS_KMS_REGION        = "ap-east-1"

# Multi-Signer Configuration
MULTI_SIGNER_MODE      = "single"       # 或 "multi" / "threshold"
MULTI_SIGNER_ENABLED   = "privy,kms"   # 启用的签名者
MULTI_SIGNER_THRESHOLD = "2"           # threshold 模式最小权重
```

```bash
# 敏感密钥通过 wrangler secret 设置，绝不在代码中硬编码
wrangler secret put AWS_KMS_KEY_ID
# 输入: arn:aws:kms:ap-east-1:423623858235:key/dcbaaa1e-649c-4320-83f1-f10344444c42

wrangler secret put AWS_ACCESS_KEY_ID
# 输入: <YOUR_AWS_ACCESS_KEY_ID>

wrangler secret put AWS_SECRET_ACCESS_KEY
# 输入: <YOUR_AWS_SECRET_ACCESS_KEY>
```

### 10.3 secp256k1 vs ed25519

| 曲线 | 适用链 |
|------|--------|
| secp256k1（AWS KMS ECC_SECG_P256K1） | Ethereum / TRON / EVM 链 |
| ed25519 | Solana |

KMS 签名适用于 TRON/EVM 交易签名（secp256k1 直签）；**KMS 不支持 ed25519**，Solana 链上签名在 Phase 1 由 Privy signAndSendTransaction 完成，Phase N 由 Nitro Enclave 内代码完成 ed25519 阈值签名，KMS 只负责加密碎片静态存储（key wrapping/unwrapping）。

### 10.4 签名使用场景（Phase 1：Cloudflare Workers）

**场景 1：单签名（仅 Privy）**
```toml
MULTI_SIGNER_MODE    = "single"
MULTI_SIGNER_ENABLED = "privy"
```

**场景 2：双重签名（Privy + KMS）**
```toml
MULTI_SIGNER_MODE    = "multi"
MULTI_SIGNER_ENABLED = "privy,kms"
```

**场景 3：门限签名（任意一方通过）**
```toml
MULTI_SIGNER_MODE      = "threshold"
MULTI_SIGNER_ENABLED   = "privy,kms"
MULTI_SIGNER_THRESHOLD = "1"
```

### 10.5 TRON 交易签名流程

**Phase 1（当前）**：
1. 前端构建交易
2. 计算交易哈希
3. 调用 `/api/kms/raw-sign` 获取 KMS secp256k1 签名
4. 将 KMS 签名结果组装至原始交易体，通过 TRON 节点（TronGrid API）直接广播（不经 Privy）
5. KMS CloudTrail 自动记录本次签名，作为审计证据

**Phase N（目标）**：
1. 前端构建交易
2. 计算交易哈希
3. 调用 `/api/kms/raw-sign` 获取 KMS secp256k1 签名（KMS HSM 内直签，私钥不离 HSM）
4. 使用 KMS 签名直接广播交易（Privy 不参与）
5. KMS CloudTrail 自动留存审计记录

---

## 十一、API 接口参考（Phase 1：Cloudflare Workers 当前实现）

**API 域名**: `https://api.mulletfinance.xyz`

### GET /api/kms/status — KMS 状态

```bash
curl -s https://api.mulletfinance.xyz/api/kms/status | jq .
```

**响应**：

```json
{
  "kms": {
    "enabled": true,
    "region": "ap-east-1",
    "keyId": "***44444c42"
  },
  "multiSigner": {
    "config": {
      "mode": "single",
      "threshold": 1,
      "signers": [
        { "type": "privy", "enabled": true, "required": true, "weight": 1 },
        { "type": "kms", "enabled": true, "required": false, "weight": 1 }
      ]
    },
    "availableSigners": ["privy", "kms"]
  }
}
```

---

### GET /api/kms/public-key — 获取 KMS 公钥

```bash
curl -s https://api.mulletfinance.xyz/api/kms/public-key | jq .
```

**响应**：

```json
{
  "uncompressed": "04f9517bc6f3ef3dcc8d683c2b695b1499e8d9408efc85ef8af4b803f04cbfffb247042c3f380618fe3ad9bc8156c5ad802ff241dbcd3d858789984f3a97bbd231",
  "compressed": "03f9517bc6f3ef3dcc8d683c2b695b1499e8d9408efc85ef8af4b803f04cbfffb2",
  "format": "secp256k1",
  "keyId": "***44444c42"
}
```

---

### POST /api/kms/sign — KMS 签名

```bash
curl -s -X POST https://api.mulletfinance.xyz/api/kms/sign \
  -H "Content-Type: application/json" \
  -d '{"hash": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"}' | jq .
```

**请求参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `hash` | string | ✅ | 32 字节 hex 格式的消息哈希（带或不带 0x 前缀） |

**响应**：

```json
{
  "signature": "0x90bc138d34c01bce8eb63e87fa27b267001e0bd0bd0e6d0da44bb8a62eac36ca4195d826dc1fbf24d739720119874862907eb134cb3ad2f2af741f3439064c48",
  "r": "0x90bc138d34c01bce8eb63e87fa27b267001e0bd0bd0e6d0da44bb8a62eac36ca",
  "s": "0x4195d826dc1fbf24d739720119874862907eb134cb3ad2f2af741f3439064c48",
  "success": true
}
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `signature` | string | 64 字节签名（r + s 拼接） |
| `r` | string | 签名 r 值（32 字节） |
| `s` | string | 签名 s 值（32 字节，已 Low-S 规范化） |
| `success` | boolean | 签名是否成功 |

---

### POST /api/kms/verify — 签名验证

```bash
curl -s -X POST https://api.mulletfinance.xyz/api/kms/verify \
  -H "Content-Type: application/json" \
  -d '{
    "messageHash": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    "signature": "90bc138d34c01bce8eb63e87fa27b267001e0bd0bd0e6d0da44bb8a62eac36ca4195d826dc1fbf24d739720119874862907eb134cb3ad2f2af741f3439064c48",
    "publicKey": "04f9517bc6f3ef3dcc8d683c2b695b1499e8d9408efc85ef8af4b803f04cbfffb247042c3f380618fe3ad9bc8156c5ad802ff241dbcd3d858789984f3a97bbd231"
  }' | jq .
```

**请求参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `messageHash` | string | ✅ | 32 字节 hex 格式消息哈希 |
| `signature` | string | ✅ | 64 字节 hex 格式签名（r + s） |
| `publicKey` | string | ✅ | 65 字节未压缩公钥（以 04 开头） |

**响应（有效签名）**：

```json
{
  "success": true,
  "valid": true,
  "details": { "messageHashLength": 32, "signatureLength": 64, "publicKeyFormat": "uncompressed" }
}
```

**验证原理（secp256k1 ECDSA）**：

```
给定：消息哈希 z，签名 (r, s)，公钥 Q
1. s_inv = s⁻¹ mod n
2. u1 = z * s_inv mod n
3. u2 = r * s_inv mod n
4. R = u1*G + u2*Q
5. 验证：R.x mod n == r  → 相等则签名有效
```

任何对签名的修改（哪怕一个字节）都会导致 `R.x mod n ≠ r`，验证失败。

---

### POST /api/kms/multi-sign — 多签名

```bash
POST /api/kms/multi-sign
Authorization: Bearer <privy_access_token>
Content-Type: application/json
```

```json
// 请求
{ "walletId": "...", "hash": "0x...", "privyTransaction": "base64...", "sponsor": true }

// 响应
{
  "success": true,
  "signatures": [
    { "signer": "privy", "success": true, "txHash": "..." },
    { "signer": "kms", "success": true, "signature": "0x..." }
  ],
  "totalWeight": 2,
  "requiredWeight": 2,
  "finalTxHash": "..."
}
```

---

### POST /api/kms/raw-sign — 原始签名（TRON）

```bash
POST /api/kms/raw-sign
Authorization: Bearer <privy_access_token>
Content-Type: application/json
```

```json
// 请求
{ "walletId": "...", "hash": "0x...", "useBoth": true }
```

---

### API 测试结果总结

| 端点 | 状态 | 说明 |
|------|------|------|
| `GET /api/kms/status` | ✅ | KMS 和 Privy 都已启用 |
| `GET /api/kms/public-key` | ✅ | 成功获取 secp256k1 公钥（65 字节） |
| `POST /api/kms/sign` | ✅ | 签名成功，Low-S 已规范化 |
| `POST /api/kms/verify` | ✅ | 有效签名验证通过 |
| 无效签名验证 | ✅ | 正确拒绝篡改的签名 |

**当前生产配置**：签名模式 `single`，可用签名者 `privy` + `kms`，KMS 区域 `ap-east-1`（香港）

---

## 十二、代码文件结构

```
backend/src/
├── services/
│   ├── kms-signer.ts       # AWS KMS 签名器
│   └── multi-signer.ts     # 多签名管理器
├── routes/
│   └── kms-routes.ts       # KMS API 路由
└── index.ts                # 主入口（包含路由挂载）
```

---
