# Solana Memo 上链 E2E 测试指南

## 📋 概述

本文档说明如何运行 Solana Memo 上链的端到端（E2E）测试，验证完整的上链流程。

## 🏗️ 测试架构

```
┌─────────────────────────────────────────────────────────────────┐
│                        E2E 测试流程                              │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│  Java 测试                         Backend 测试                   │
│  ┌─────────────────┐              ┌─────────────────┐          │
│  │ SolanaMemoE2E   │              │ solana-memo-e2e │          │
│  │ Test.java       │              │ .spec.ts        │          │
│  └────────┬────────┘              └────────┬────────┘          │
│           │                                │                    │
│           ▼                                ▼                    │
│  ┌─────────────────────────────────────────────────────┐       │
│  │              Backend API (/api/solana-wallet/memo)   │       │
│  └─────────────────────────────────────────────────────┘       │
│                            │                                    │
│                            ▼                                    │
│  ┌─────────────────────────────────────────────────────┐       │
│  │              Solana Blockchain (Memo Program)        │       │
│  └─────────────────────────────────────────────────────┘       │
│                                                                 │
└─────────────────────────────────────────────────────────────────┘
```

## 🧪 测试类型

### 1. Mock 测试（默认）

不需要真实的 Solana 网络连接，使用模拟数据测试逻辑正确性。

```bash
# Backend
cd backend && npm test -- solana-memo-e2e

# Java
cd mpx-trade && mvn test -pl trade-service/trade-solana -Dtest=SolanaMemoE2ETest
```

### 2. 真实 E2E 测试

发送真实交易到 Solana 网络，需要配置 Privy 钱包。

```bash
# Backend
REAL_E2E=true npm test -- solana-memo-e2e

# Java
REAL_E2E=true mvn test -pl trade-service/trade-solana -Dtest=SolanaMemoE2ETest
```

## 📁 测试文件位置

| 文件 | 路径 | 说明 |
|------|------|------|
| Backend E2E | `backend/test/solana-memo-e2e.spec.ts` | TypeScript E2E 测试 |
| Java E2E | `mpx-trade/trade-service/trade-solana/src/test/java/org/trade/solana/e2e/SolanaMemoE2ETest.java` | Java E2E 测试 |
| 测试脚本 | `run-e2e-tests.sh` | 一键运行脚本 |

## 🔧 配置要求

### 真实 E2E 测试前置条件

1. **Backend 部署**
   ```bash
   cd backend && npm run deploy
   ```

2. **Privy 钱包配置**
   - 确保 `tradeAccountId` 对应的 Privy 钱包已创建
   - KV 中存在钱包映射：
     - `solana:wallet:trade-account:{tradeAccountId}` → walletId
     - `solana:wallet:address:{walletId}` → walletAddress

3. **环境变量**
   ```bash
   # Backend (.dev.vars)
   PRIVY_APP_ID=your-app-id
   PRIVY_APP_SECRET=your-app-secret
   SESSION_SIGNER_ID=your-signer-id
   SESSION_SIGNER_PRIVATE_KEY=wallet-auth:your-private-key
   
   # Java (application-test.yml)
   cf-workers-api:
     base-url: https://your-backend-url
     api-key: your-api-key
   ```

## 📊 测试覆盖内容

### Mock 测试

| 测试项 | 说明 |
|--------|------|
| VO 序列化 | 验证 SolanaMemoRequest/Response 序列化 |
| Memo 大小 | 验证 566 bytes 限制 |
| 状态枚举 | 验证状态码正确 |
| 串行处理 | 验证账户级别串行逻辑 |
| 完整流程 | 模拟 INIT_CREATE → SOLANA_WAIT → SOLANA_SUCCESS |

### 真实 E2E 测试

| 测试项 | 说明 |
|--------|------|
| 钱包查找 | 根据 tradeAccountId 查找 Privy 钱包 |
| Memo 构造 | 构造 Memo 指令 |
| Privy 签名 | 使用 Privy 钱包签名 |
| Solana 提交 | 提交交易到 Solana |
| 交易确认 | 验证 signature 返回 |

## 🚀 一键运行

```bash
# 赋予执行权限
chmod +x run-e2e-tests.sh

# 运行 Mock 测试
./run-e2e-tests.sh

# 运行真实 E2E 测试
./run-e2e-tests.sh --real

# 运行所有测试
./run-e2e-tests.sh --all
```

## 📝 测试输出示例

### Mock 测试输出

```
✓ should validate memo request parameters
✓ should reject memo larger than 566 bytes
✓ should accept memo within 566 bytes
✓ should complete memo upload flow
✓ should validate status transitions
✓ should block processing if prior record exists
```

### 真实 E2E 测试输出

```
📤 发送 Memo 交易请求...
📥 收到响应: {"success":true,"signature":"5abc...xyz"}
✅ 交易成功!
📝 Signature: 5abc...xyz
🔗 Explorer: https://solscan.io/tx/5abc...xyz
```

## ⚠️ 注意事项

1. **Gas 费用**：真实 E2E 测试会消耗 Solana SOL 作为 Gas 费（由 Privy Gas Sponsorship 支付）

2. **测试账户**：确保测试用的 `tradeAccountId` 已创建 Privy 钱包

3. **网络环境**：真实测试需要能访问 Solana RPC 和 Privy API

4. **速率限制**：频繁测试可能触发 API 速率限制

## 🔍 故障排查

### 错误：Wallet not found

```
原因：tradeAccountId 对应的钱包不存在
解决：创建钱包 POST /api/solana-wallet/create
```

### 错误：Memo too large

```
原因：memo 内容超过 566 bytes
解决：压缩 JSON 或分批上链
```

### 错误：Transaction failed

```
原因：Privy 签名或 Solana 提交失败
解决：检查 Privy 配置和 Solana RPC 连接
```

## 📚 相关文档

- [上链架构文档](mpx-trade/上链架构文档.md)
- [上链需求文档](mpx-trade/trade_sync_solana上链需求文档.md)
- [Backend README](backend/README.md)
