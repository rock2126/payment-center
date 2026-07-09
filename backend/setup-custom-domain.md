# 配置 api.mulletfinance.xyz 自定义域名

## 步骤 1: 在 Cloudflare Dashboard 中配置

1. 访问 Workers 控制台：
   https://dash.cloudflare.com/ec9b597fa02615ca6a0e62b7ff35d0cc/workers/services/view/mullet-backend-serverless-prod-prod

2. 点击 **Settings** 标签

3. 点击 **Domains & Routes** 部分的 **Add** 按钮

4. 选择 **Custom Domain**

5. 输入：`api.mulletfinance.xyz`

6. 点击 **Add Custom Domain**

Cloudflare 会自动：
- 创建 DNS CNAME 记录指向 Worker
- 生成 SSL 证书（通常 1-5 分钟）

## 步骤 2: 使用 wrangler CLI 配置（可选）

或者使用命令行：

```bash
cd /Users/joung-un/mars-projects/backend
wrangler domains add api.mulletfinance.xyz
```

## 验证部署

配置完成后，测试 API：

```bash
# 测试健康检查
curl https://api.mulletfinance.xyz/health

# 测试 Mars API
curl https://api.mulletfinance.xyz/v1/api/mars/health
```

## 当前配置

- **Worker 名称**: mullet-backend-serverless-prod
- **默认 URL**: https://mullet-backend-serverless-prod.jongun2038.workers.dev
- **自定义域名**: api.mulletfinance.xyz (待配置)

配置完成后，前端将使用 `https://api.mulletfinance.xyz` 作为 API 端点。
