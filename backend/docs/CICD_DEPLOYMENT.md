# Backend CI/CD 部署文档

本文档描述 `backend/`（Cloudflare Workers）的分支策略、GitHub Actions 工作流、所需 secrets，以及部署相关的排障记录。

## 1. 分支策略

| 分支   | 环境       | wrangler 参数           | wrangler.toml 对应配置        |
|--------|------------|--------------------------|-------------------------------|
| `main` | 生产环境   | `wrangler deploy --env=''` | 顶层配置（无 `[env.xxx]` 前缀） |
| `dev`  | 开发环境   | `wrangler deploy --env development` | `[env.development]`（行 281） |
| `test` | 测试环境   | `wrangler deploy --env test`        | `[env.test]`（行 356）         |

`main`/`dev`/`test` 均已从原 `main` 创建并推送到 `origin`（`github.com/jokerr9/mullet`），三个分支的部署 workflow 均已验证跑通（`build-and-test` + `deploy` 均为 `success`）。

> ⚠️ **main 分支保护未启用**：GitHub 的 Branch Protection / Rulesets 对私有仓库需要 GitHub Pro（当前账号为 Free，API 返回 403 "Upgrade to GitHub Pro or make this repository public"）。目前 `main` 仍可被直接 push，仅依赖团队约定走 PR。后续升级 Pro 后可重新启用。

## 2. 工作流文件

[`.github/workflows/backend-ci-cd.yml`](../../.github/workflows/backend-ci-cd.yml)

- 触发条件：`push` / `pull_request` 到 `main`/`dev`/`test`，且改动路径包含 `backend/**` 或该 workflow 文件本身。
- `build-and-test` job：`npm ci` → `tsc --noEmit` 类型检查 → `npm run test:unit`。PR 只跑到这一步，不部署。
- `deploy` job：仅在 `push` 事件触发（PR 不部署），根据 `github.ref_name` 选择对应分支的 `wrangler deploy` 命令。

## 3. 所需 GitHub Secrets

| Secret 名称 | 说明 | 当前状态 |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token，使用 **"Edit Cloudflare Workers"** 模板创建 | 已配置 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID，取自 `wrangler.toml` 的 `account_id`（`ec9b597fa02615ca6a0e62b7ff35d0cc`） | 已配置 |

设置方式（**必须在本地终端交互式输入，不要把 token 粘贴到聊天/文档/commit 里**）：

```bash
gh secret set CLOUDFLARE_API_TOKEN --repo jokerr9/mullet
gh secret set CLOUDFLARE_ACCOUNT_ID --repo jokerr9/mullet --body "<account_id>"
```

验证：

```bash
gh secret list --repo jokerr9/mullet
```

## 4. 已知问题与修复记录

1. **`npm ci` ERESOLVE 冲突**：`@privy-io/node@0.25.0` peerOptional 依赖 `@solana/kit@^5.1.0`，与根依赖 `@solana/kit@^7.0.0` 冲突，`npm ci` 默认严格校验 peer deps 导致 CI 失败。
   - 修复：新增 [`backend/.npmrc`](../.npmrc)，内容 `legacy-peer-deps=true`，本地与 CI 行为保持一致。
2. **Node 版本过低**：`wrangler@4.x` 要求 Node ≥ 22，工作流最初固定 Node 20 导致 `Deploy` 步骤直接报错退出。
   - 修复：workflow 中两处 `node-version` 改为 `'22'`。
3. **`CLOUDFLARE_API_TOKEN` 格式错误（HTTP 400, code 6111 Invalid Authorization header）**：因交互式粘贴 token 时带入了多余空格/换行，导致 wrangler 认证请求头非法。
   - 修复：重新通过 `gh secret set CLOUDFLARE_API_TOKEN` 交互式输入，使用 Cloudflare Dashboard 的 Copy 按钮复制 token，避免手动选取带入空白字符。

## 5. 手动重新触发部署

工作流带 `paths` 过滤，空 commit（无文件变更）不会触发新的 run。如需在未修改代码的情况下重新部署（例如仅更新了 secret 后验证），使用：

```bash
gh run list --repo jokerr9/mullet --limit 5
gh run rerun <run-id> --repo jokerr9/mullet
```

## 6. Cloudflare API Token 创建指引

1. https://dash.cloudflare.com/profile/api-tokens → **Create Token**
2. 选择模板 **"Edit Cloudflare Workers"**
3. Account Resources → 选中项目所在账号
4. Zone Resources → 若 `wrangler.toml` 中配置了自定义域名路由（`[[routes]]`），选择对应 Zone；不确定可选 "All zones"
5. Create Token，复制后立即通过 `gh secret set` 存入仓库 secret（**不要**粘贴到任何聊天工具、文档或代码中）
