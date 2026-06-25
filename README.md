# Mullet Projects - Solana 链上交易平台

一个基于 Solana 区块链的去中心化交易平台，集成智能合约、Java 后端服务和企业级微服务框架。

## 📁 项目结构

```
mullet-projects/
├── mullet-solana/          # Java 后端服务
├── mullet-contracts/       # Solana 智能合约
└── bladex-framework/       # 企业级微服务框架
```

---

## Java 后端服务 (mullet-solana)

基于 **Spring Boot 3.2.4 + Java 17** 的微服务架构，提供 Solana 交易平台的后端 API 服务。

### 模块说明

| 模块 | 说明 | 产物 |
|------|------|------|
| **trade-common** | 公共工具库（缓存、配置、常量、I18n） | trade-common.jar (28KB) |
| **trade-service-api** | API 接口定义层 | - |
| └─ trade-solana-api | Solana 交易 API 接口 | trade-solana-api.jar (14KB) |
| **trade-service** | 业务服务实现 | - |
| └─ **trade-solana** | Solana 交易服务主程序 | **trade-solana.jar (104MB)** |

### 技术栈

- **框架**: Spring Boot 3.2.4, Spring Cloud
- **持久层**: MyBatis
- **缓存**: Redis
- **消息队列**: RabbitMQ (Spring AMQP)
- **安全**: JWT, XSS 防护
- **其他**: BladeX 框架集成

### 编译构建

```bash
# 编译所有模块
make all

# 仅编译 mullet-solana
make solana

# 快速编译（跳过测试）
make quick

# 清理编译产物
make clean
```

### 运行服务

```bash
java -jar mullet-solana/target/trade-solana.jar
```

---

## ⛓️ Solana 智能合约 (mullet-contracts)

基于 **Anchor 0.32.1 + Rust** 的链上智能合约程序。

### 合约 1: mars-trade-dapp (交易 DApp)

去中心化交易合约，支持杠杆交易、保证金管理和跟单功能。

#### 核心功能

**交易模块 (trade/)**

- `init_lb_pool` - 初始化流动性池
- `init_account` - 创建交易账户
- `init_bag_order` - 创建订单
- `close_bag_order` - 关闭订单
- `tradeing` - 执行交易
  - 支持做多/做空
  - 杠杆倍数设置
  - 手续费、库存费、利润费计算
- `add_sub_margin` - 增减保证金
- `recharge` - 充值
- `withdraw` - 提现

**跟单模块 (follow/)**

- `init_follow_pool` - 创建跟单池（主账户发起）
- `purchase_shares` - 购买跟单份额
- `redeem_shares` - 赎回份额（含利润分成）

#### 编译产物

```
mars_trade_dapp.so (488KB)
mars_trade_dapp-keypair.json
```

### 合约 2: mxlp-swap (流动性池交换)

MXLP 代币的自动做市商（AMM）流动性池管理合约。

#### 编译产物

```
mxlp_swap.so (412KB)
mxlp_swap-keypair.json
```

### 编译合约

```bash
# 编译 mars-trade-dapp
cd mullet-contracts/mars-trade-dapp
anchor build

# 编译 mxlp-swap
cd mullet-contracts/mxlp-swap
anchor build
```

### 测试合约

```bash
cd mullet-contracts/mars-trade-dapp
anchor test

cd mullet-contracts/mxlp-swap
anchor test
```

---

## 🏗️ BladeX 企业级框架 (bladex-framework)

提供 50+ 微服务基础模块的企业级框架。

### 核心模块

| 分类 | 模块 |
|------|------|
| **核心** | blade-core-boot, blade-core-tool, blade-core-launch |
| **认证授权** | blade-core-auth, blade-starter-jwt, blade-starter-secure |
| **数据层** | blade-starter-mybatis, blade-starter-redis, blade-starter-mongo |
| **缓存** | blade-starter-cache, blade-starter-ehcache |
| **数据库** | blade-starter-db-dynamic (动态数据源), blade-starter-sharding (分库分表) |
| **租户管理** | blade-starter-tenant, blade-starter-tenant-dynamic |
| **API** | blade-starter-api-crypto (加密), blade-starter-swagger |
| **监控** | blade-starter-actuate, blade-starter-prometheus, blade-starter-metrics |
| **日志追踪** | blade-starter-log, blade-starter-trace |
| **工具** | blade-starter-excel, blade-starter-oss, blade-starter-sms |
| **安全** | blade-starter-xss, blade-starter-data-scope |
| **流程引擎** | blade-starter-flowable, blade-starter-liteflow |
| **其他** | blade-starter-powerjob, blade-starter-social, blade-starter-holidays |

---

## 🛠️ 开发环境

### 必需工具

| 工具 | 版本 | 用途 |
|------|------|------|
| **Java** | 17 | 后端服务 |
| **Maven** | 3.9.11+ | Java 项目构建 |
| **Rust** | Latest | Solana 合约开发 |
| **Solana CLI** | 3.0.13+ | Solana 工具链 |
| **Anchor** | 0.32.1+ | Solana 合约框架 |
| **Node.js** | 16+ | 前端工具链 |
| **Yarn** | Latest | 包管理 |

### 环境配置

#### Java 环境

```bash
# 使用 SDKMAN 安装 Java 17
sdk install java 17.0.9-zulu
sdk use java 17.0.9-zulu
```

#### Solana 环境

```bash
# 安装 Solana CLI
sh -c "$(curl -sSfL https://release.solana.com/stable/install)"

# 安装 Anchor
cargo install --git https://github.com/coral-xyz/anchor avm --locked --force
avm install latest
avm use latest
```

---

## 📦 快速开始

### 1. 克隆项目

```bash
git clone <repository-url>
cd mullet-projects
```

### 2. 编译后端

```bash
# 使用 Makefile 编译
make all

# 或手动编译
cd mullet-solana
mvn clean install -DskipTests
```

### 3. 编译合约

```bash
# 编译所有合约
cd mullet-contracts/mars-trade-dapp && anchor build
cd ../mxlp-swap && anchor build
```

### 4. 运行服务

```bash
# 运行后端服务
java -jar mullet-solana/target/trade-solana.jar

# 配置文件位于
# mullet-solana/trade-service/trade-solana/src/main/resources/application.yml
```

---

## 📋 编译产物

### Java 服务

```
mullet-solana/target/trade-solana.jar          # 104MB (可执行 JAR)
```

### Solana 合约

```
mullet-contracts/mars-trade-dapp/target/deploy/
├── mars_trade_dapp.so                          # 488KB (合约程序)
└── mars_trade_dapp-keypair.json               # 程序密钥

mullet-contracts/mxlp-swap/target/deploy/
├── mxlp_swap.so                                # 412KB (合约程序)
└── mxlp_swap-keypair.json                     # 程序密钥
```

---

## 🔧 常用命令

### Makefile 命令

```bash
make help              # 显示帮助信息
make all               # 编译整个项目
make solana            # 编译 mullet-solana
make quick             # 快速编译（跳过测试）
make clean             # 清理编译产物
make clean-all         # 深度清理
make list-jars         # 列出生成的 JAR 文件
make version           # 显示版本信息
```

### Anchor 命令

```bash
anchor build           # 编译合约
anchor test            # 运行测试
anchor deploy          # 部署合约
anchor clean           # 清理编译产物
```

---

## 📝 配置说明

### Maven 配置

配置文件位于 `.mvn/settings.xml`，包含：

- Aliyun Maven 镜像
- BladeX 私有仓库
- GitHub Packages 配置

### Anchor 配置

各合约的 `Anchor.toml` 配置：

- 集群: devnet
- 钱包: `~/.config/solana/id.json`
- 测试框架: Mocha

---

## 🏗️ 架构说明

### 整体架构

```
┌─────────────────────────────────────────────────────────┐
│                    用户界面 / DApp                        │
└────────────────┬────────────────────────────────────────┘
                 │
        ┌────────┴─────────┐
        ▼                  ▼
┌───────────────┐   ┌──────────────────┐
│  Java 后端服务 │◄─►│  Solana 智能合约  │
│  (API/WS/MQ)  │   │  (链上交易逻辑)   │
└───────┬───────┘   └──────────────────┘
        │
        ▼
┌───────────────┐
│  数据库/缓存   │
│  Redis/MySQL  │
└───────────────┘
```

### 交易流程

1. 用户通过 DApp 发起交易请求
2. Java 后端验证并预处理请求
3. 调用 Solana 合约执行链上交易
4. 合约返回结果，后端记录日志
5. 通过 WebSocket 推送状态更新

---

## 🤝 贡献指南

欢迎提交 Issue 和 Pull Request！

### 代码规范

- Java: 遵循 Spring Boot 规范
- Rust: 遵循 Anchor 框架规范
- 提交前运行测试

---

## 📄 许可证

请查看 LICENSE 文件了解详情。

---

## 📞 联系方式

如有问题或建议，请通过以下方式联系：

- Issue Tracker: [GitHub Issues]
- Email: trade@gmail.com

---

**版本信息**

- Mullet Solana: 4.6.0.RELEASE
- BladeX Framework: 4.6.0.RELEASE
- Anchor: 0.32.1
- Solana CLI: 3.0.13
