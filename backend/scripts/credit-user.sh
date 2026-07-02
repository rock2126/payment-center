#!/usr/bin/env bash
#
# credit-user.sh — 给用户手动补单充值 USDC (调用 /api/musd/manual-credit)
#
# 用法:
#   ./credit-user.sh <tradeAccountId> <USDC金额> [备注]
#
# 示例:
#   ./credit-user.sh 152601048 20            # 给账户 152601048 充 20 USDC
#   ./credit-user.sh 152601048 2000 "补单"   # 充 2000 USDC,带备注
#
# 说明:
#   - 金额按「USDC 美元数」填,支持小数(如 20.5),脚本自动转成 6 位微单位。
#   - refTxHash 每次自动生成、保证唯一 —— 所以每次运行都会真实充值。
#   - 成功:返回含 "musdTxHash" 且无 "alreadyDone"。
#   - 看到 "alreadyDone":true 说明 ref 撞了(极少见),重跑一次即可。
#
set -euo pipefail

# ===== 配置(改这里) =====
# MULLET_ADMIN_KEY 必须通过环境变量传入，不要把真实 admin key 硬编码进脚本
# （之前的默认值已经泄露进 git 历史，必须在 Cloudflare 上轮换 ADMIN_API_KEY）。
: "${MULLET_ADMIN_KEY:?Set MULLET_ADMIN_KEY in your environment before running this script}"
KEY="${MULLET_ADMIN_KEY}"
BASE="${MULLET_API_BASE:-https://api.mulletfinance.xyz}"
TOKEN_ID="SOL_USDC"
CHAIN_ID="SOL"
# =========================

ACCT="${1:-}"
USDC="${2:-}"
NOTE="${3:-ops manual credit}"

if [[ -z "$ACCT" || -z "$USDC" ]]; then
  echo "用法: $0 <tradeAccountId> <USDC金额> [备注]" >&2
  echo "示例: $0 152601048 20" >&2
  exit 1
fi

# 校验:账户为纯数字
if ! [[ "$ACCT" =~ ^[0-9]+$ ]]; then
  echo "❌ tradeAccountId 必须是数字: $ACCT" >&2
  exit 1
fi
# 校验:金额为正数(允许小数)
if ! [[ "$USDC" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
  echo "❌ 金额必须是正数(USDC): $USDC" >&2
  exit 1
fi

# USDC → 6 位微单位(整数)。用 awk 避免浮点误差,四舍五入到整数微单位。
MICRO=$(awk -v a="$USDC" 'BEGIN{ printf "%.0f", a * 1000000 }')
if [[ "$MICRO" == "0" ]]; then
  echo "❌ 金额过小,换算后为 0 微单位: $USDC" >&2
  exit 1
fi

# 唯一 refTxHash:账户 + 时间戳(秒) + 随机后缀,保证每次充值都生效
REF="MC-${ACCT}-$(date +%Y%m%d%H%M%S)-${RANDOM}"

echo "→ 充值账户=${ACCT}  金额=${USDC} USDC (${MICRO} 微单位)  ref=${REF}"

RESP=$(curl -s -m 120 -X POST "${BASE}/api/musd/manual-credit" \
  -H "X-API-Key: ${KEY}" -H 'Content-Type: application/json' \
  -d "{\"tradeAccountId\":\"${ACCT}\",\"amount\":\"${MICRO}\",\"refTxHash\":\"${REF}\",\"tokenId\":\"${TOKEN_ID}\",\"chainId\":\"${CHAIN_ID}\",\"note\":\"${NOTE}\"}")

echo "$RESP"

# 简单判定结果
if echo "$RESP" | grep -q '"alreadyDone":true'; then
  echo "⚠️  命中幂等(refTxHash 撞了),本次未充值,请重跑。" >&2
  exit 2
elif echo "$RESP" | grep -q '"success":true'; then
  echo "✅ 充值成功。"
else
  echo "❌ 充值失败,见上方返回。" >&2
  exit 1
fi
