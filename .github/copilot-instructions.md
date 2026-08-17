# Mullet Projects - Copilot 指令

## 协作原则

1. 收到明确任务后直接执行，先从用户给出的文件、符号、失败命令或日志开始定位。
2. 只读取足以形成一个可验证假设的局部上下文，然后做最小修改；修改后优先运行针对性测试、类型检查或编译。
3. 主动检查相关日志、部署状态和资源状态，但不要把无关问题扩大到本次任务。
4. 不执行 `git commit`、`git push`、生产部署、生产重启、真实资金写操作或破坏性数据库操作，除非用户明确要求。
5. 保留用户已有的无关改动；不要使用 `git reset --hard` 或 `git checkout --` 覆盖工作区。
6. 使用工具直接完成工作，最后简洁说明改动、验证结果和仍存在的风险。

## 安全边界

- 不读取、打印或提交私钥、API key、密码、Cookie、Worker secret、`.env`、`.dev.vars`、`*.pem` 等敏感值。
- `backend/wrangler.toml` 只保存非敏感配置；密钥使用 `wrangler secret put` 交互式写入。
- Lark/飞书机器人 Webhook 是半密钥，只能写入 secret，不能写入代码、日志或聊天记录。
- 生产环境操作先做只读检查。涉及出金、转账、链上写操作时，默认只做分析和验证，不主动发起真实交易。

## 实际工程

这是当前仓库的多项目工作区，具体技术栈以各子项目的配置文件为准。

| 目录 | 实际职责 | 主要技术 |
|------|----------|----------|
| `backend/` | Mullet 后端 API、定时任务、资金流和多链钱包服务 | TypeScript、Cloudflare Workers、Hono、D1/Drizzle |
| `mpx-trade/` | Java 交易服务，当前重点是 `trade-solana` | Java 17、Maven、Spring Boot/SpringBlade、SolanaJ、Privy/Safeheron |
| `bladex-framework/` | `mpx-trade` 使用的本地 BladeX 框架源码 | Java、Maven |
| `mullet-frontend/` | 用户端 Web 前端 | 以目录内 `package.json` 为准 |
| `mullet-manager/` | 管理端 Web 前端 | 以目录内 `package.json` 为准 |
| `mullet-contracts/` | 链上合约和相关 dApp | 以子目录内配置为准 |
| `docker-compose/` | `trade-solana` 的 Docker Compose 配置 | Docker Compose |
| `misc/` | 运维和联调脚本、临时工具 | Shell/Python/JavaScript |

不要依据本文件猜测目录、服务或端口；需要时以当前代码、`package.json`、`pom.xml`、`Makefile`、`wrangler.toml` 和 Compose 文件为准。

## Backend Worker

`backend/` 的生产 Worker 名为 `mullet-backend-serverless-prod`，配置在 `backend/wrangler.toml` 顶层；环境如下：

- 生产：顶层配置，域名 `api.mulletfinance.xyz` / `api-prod.mulletfinance.xyz`
- 开发：`--env development`，Worker 名为 `mullet-backend-serverless-development`
- 测试：`--env test`，Worker 名为 `mullet-backend-serverless-test`

常用命令：

```bash
cd backend
npm install
npm run test:unit
npm run test:workers
npm run test:integration
npm run verify
npm run deploy              # 生产部署，需用户明确要求
npm run deploy:dev
npm run deploy:test
```

生产顶层 Worker 的 secret 命令使用空环境名，避免误写到 development/test：

```bash
npx wrangler secret put <SECRET_NAME> --env="" --config wrangler.toml
npx wrangler secret list --env="" --config wrangler.toml
```

测试和开发分别使用 `--env test`、`--env development`。输入 secret 时让用户直接在终端粘贴，不要把值放进命令参数、脚本或日志。

关键告警 secret 名称：

- `LARK_ERROR_WEBHOOK_URL`：全局 `console.error` 错误告警
- `LARK_WEBHOOK_URL`：通用运维告警
- `BILLING_LARK_WEBHOOK_URL`：账单和 Gas 对账告警
- `LARK_POLICY_AUDIT_WEBHOOK_URL`：Privy 策略巡检告警

`LARK_ERROR_WEBHOOK_URL` 缺失时，业务仍可运行，但错误告警不会外发。

## Java trade-solana

`mpx-trade` 使用 Java 17 和 Maven；`trade-solana` 负责 Solana 入金、MUSD 结算、Safeheron 结算确认、交易状态回调和相关定时任务。生产服务运行在 Docker Compose 的 `trade-solana` 容器中。

常用命令：

```bash
make check-env
make solana                 # 编译 BladeX 后再编译 mpx-trade
make package                # 打包 mpx-trade
make test                   # 运行 mpx-trade 测试
make quick                  # 跳过测试和文档的快速编译
make list-jars
```

生产部署相关命令具有副作用，只有用户明确要求时执行：

```bash
make deploy-prod            # 编译、上传 JAR、重启生产容器
make deploy-only-prod       # 上传已有 JAR、重启生产容器
make upload-prod            # 只上传 JAR
make restart-prod           # 只重启生产容器
make ssh-prod
make logs-prod
```

生产 SSH 私钥是仓库根目录的 `mullet-solana-prod.pem`，必须保持权限 `600`，绝不打印或提交。测试环境使用 `mullet-solana-test.pem`，同样按敏感文件处理。

## 日志和生产诊断

### Cloudflare backend

backend 的生产和测试日志通过 Grafana Loki MCP 查询，不要用 SSH 或本地 Docker 日志猜测 Worker 状态：

- Loki 数据源：`grafanacloud-logs`
- 主要标签：`service_name`、`deployment_environment_name`
- 生产流：`{service_name="mullet-backend-serverless-prod"}`
- 测试流：`{service_name="mullet-backend-serverless-test"}`

推荐顺序：先用 Loki stats 确认流有数据，再用 patterns/日志查询；常用时间范围为 `now-1h`。相关工具是 `list_loki_label_names`、`list_loki_label_values`、`query_loki_stats`、`query_loki_patterns` 和 `query_loki_logs`。查询时不要使用空选择器 `{}`。

### Java trade-solana

生产 `trade-solana` 不在 Kubernetes 中，使用生产 SSH + Docker Compose：

```bash
ssh -i ./mullet-solana-prod.pem -o BatchMode=yes \
  -o StrictHostKeyChecking=no ubuntu@<PROD_HOST> \
  'cd /home/ubuntu/docker-compose && docker compose ps'

ssh -i ./mullet-solana-prod.pem -o BatchMode=yes \
  -o StrictHostKeyChecking=no ubuntu@<PROD_HOST> \
  'cd /home/ubuntu/docker-compose && docker compose logs --since 1h --no-color trade-solana'
```

先检查 `docker compose ps --all`、容器重启次数和最近日志，再考虑重启。当前生产 Compose 还可能包含 Safeheron Cosigner、Cosigner MySQL、`safeheron-proxy`、`cloudflared-tunnel` 和 Beszel agent；实际清单以服务器上的 `docker ps -a` 为准。

### 日志敏感信息

查询结果可能包含钱包地址、交易哈希、请求 ID 或业务金额。向用户汇报时只保留诊断所需的时间、组件、错误类型和结果，不复制完整密钥、认证头或大段原始日志。

## Git 和远程仓库

- `origin`：GitHub `jokerr9/mullet`
- `gitee`：Gitee `mullet-wynn/mullet_wallet`
- 比较远程状态前执行 `git fetch --all --prune`。
- 主要分支是 `main`、`test`、`dev`；比较时使用同名远程分支，如 `origin/main` 与 `gitee/main`，不要把旧的 `gitee/master` 当作当前生产基线。
- 用户明确要求同步时再执行 push；先确认目标远程、目标分支和工作区状态。

## 变更后的最低验证

- backend TypeScript：根据改动运行 `npm run test:unit`、`npm run test:workers` 或 `npm run verify`。
- Java：根据改动运行 `make test`、`make package` 或更窄的 Maven 模块测试。
- 部署/配置改动：先做 dry-run、secret 名称检查或只读日志验证；生产部署后核对 Worker/容器状态和最近日志。
- 不要因为本文件或无关模块已有的失败而扩大修改范围；在最终汇报中明确记录未运行或失败的验证。
