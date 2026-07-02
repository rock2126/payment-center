#!/bin/bash
# 从环境变量读取密钥后 push 到 Cloudflare Workers Secrets。
# 绝不要把真实密钥硬编码进这个脚本 —— 之前的版本因此把
# PRIVY_APP_SECRET / SESSION_SIGNER_PRIVATE_KEY 明文提交进了 git，已泄露并需要轮换。
set -euo pipefail
cd /Users/jong-un/mullet-projects/backend

: "${PRIVY_APP_SECRET:?Set PRIVY_APP_SECRET in your environment before running this script}"
: "${SESSION_SIGNER_PRIVATE_KEY:?Set SESSION_SIGNER_PRIVATE_KEY in your environment before running this script}"

echo -n "$PRIVY_APP_SECRET" | npx wrangler secret put PRIVY_APP_SECRET 2>&1 | grep -E "Success|Error|secret"

echo -n "$SESSION_SIGNER_PRIVATE_KEY" | npx wrangler secret put SESSION_SIGNER_PRIVATE_KEY 2>&1 | grep -E "Success|Error|secret"
