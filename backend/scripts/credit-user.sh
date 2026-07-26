#!/usr/bin/env bash
#
# credit-user.sh — 给用户手动补单充值 USDC (调用 /api/musd/manual-credit)
#
# 用法:
#   ./credit-user.sh --env prod|test <tradeAccountId> <USDC金额> [选项]
#
# 选项:
#   --env prod|test     必填，没有默认值。prod 打生产，test 打测试环境。
#   --ref <refTxHash>   幂等键。不填则由 (env, 账户, 金额, 备注) 确定性推导。
#   --note "<备注>"     备注，默认 "ops manual credit"。参与 refTxHash 推导。
#   --yes               跳过交互确认（CI/自动化用）。
#
# 示例:
#   ./credit-user.sh --env test 152601048 20
#   ./credit-user.sh --env prod 152601048 2000 --note "补单-工单1234"
#   ./credit-user.sh --env prod 152601048 20 --ref MC-152601048-manual-0001 --yes
#
# 说明:
#   - 金额按「USDC 美元数」填,支持小数(如 20.5),脚本自动转成 6 位微单位。
#   - 2026-07-26 起 refTxHash 不再每次随机生成。相同 (env/账户/金额/备注) 组合
#     推导出相同的 ref,所以重跑是真幂等的 —— 服务端返回 "alreadyDone":true 表示
#     之前那次已经充成功了,本次没有重复充值,这是正常且期望的结果。
#     要故意再充一笔同额的,请显式传一个不同的 --ref。
#   - 成功:返回含 "musdTxHash" 且无 "alreadyDone"。
#
set -euo pipefail

# ===== 鉴权 =====
# MULLET_ADMIN_KEY 必须通过环境变量传入，不要把真实 admin key 硬编码进脚本
# （之前的默认值已经泄露进 git 历史，必须在 Cloudflare 上轮换 ADMIN_API_KEY）。
# 注意：prod 和 test 的 ADMIN_API_KEY 不是同一个，切 --env 时记得换 key。
: "${MULLET_ADMIN_KEY:?Set MULLET_ADMIN_KEY in your environment before running this script}"
KEY="${MULLET_ADMIN_KEY}"

TOKEN_ID="SOL_USDC"
CHAIN_ID="SOL"

usage() {
  cat >&2 <<'USAGE'
用法: credit-user.sh --env prod|test <tradeAccountId> <USDC金额> [选项]

选项:
  --env prod|test     必填，无默认值
  --ref <refTxHash>   幂等键，默认由 (env,账户,金额,备注) 确定性推导
  --note "<备注>"     默认 "ops manual credit"
  --yes               跳过交互确认

示例:
  credit-user.sh --env test 152601048 20
  credit-user.sh --env prod 152601048 2000 --note "补单-工单1234"
USAGE
  exit 1
}

# ===== 参数解析 =====
ENV_NAME=""
ACCT=""
USDC=""
NOTE="ops manual credit"
REF=""
AUTO_YES=0
POSITIONAL=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env)   [[ $# -ge 2 ]] || { echo "❌ --env 需要一个值 (prod|test)" >&2; exit 1; }; ENV_NAME="$2"; shift 2 ;;
    --env=*) ENV_NAME="${1#*=}"; shift ;;
    --ref)   [[ $# -ge 2 ]] || { echo "❌ --ref 需要一个值" >&2; exit 1; }; REF="$2"; shift 2 ;;
    --ref=*) REF="${1#*=}"; shift ;;
    --note)  [[ $# -ge 2 ]] || { echo "❌ --note 需要一个值" >&2; exit 1; }; NOTE="$2"; shift 2 ;;
    --note=*) NOTE="${1#*=}"; shift ;;
    --yes|-y) AUTO_YES=1; shift ;;
    -h|--help) usage ;;
    -*) echo "❌ 未知参数: $1" >&2; usage ;;
    *)  POSITIONAL+=("$1"); shift ;;
  esac
done

ACCT="${POSITIONAL[0]:-}"
USDC="${POSITIONAL[1]:-}"

# ── --env 必填，没有默认值（以前默认打生产，太危险）──────────────────────────
if [[ -z "$ENV_NAME" ]]; then
  echo "❌ 必须显式指定 --env prod 或 --env test（没有默认值，防止误打生产）" >&2
  usage
fi

case "$ENV_NAME" in
  prod) DEFAULT_BASE="https://api.mulletfinance.xyz" ;;
  test) DEFAULT_BASE="https://api-test.mulletfinance.xyz" ;;
  *) echo "❌ --env 只能是 prod 或 test，收到: $ENV_NAME" >&2; exit 1 ;;
esac

# MULLET_API_BASE 仍可覆盖（本地起 wrangler dev 时用），但 --env 依然必填
BASE="${MULLET_API_BASE:-$DEFAULT_BASE}"

if [[ -z "$ACCT" || -z "$USDC" ]]; then
  echo "❌ 缺少 tradeAccountId 或金额" >&2
  usage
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

# ── refTxHash：确定性推导，让重跑真的幂等 ────────────────────────────────────
# 以前是 `MC-<acct>-<时间戳>-<RANDOM>`，每次都不一样，所以服务端的幂等保护永远
# 不会命中 —— 每次运行都是一笔真实充值。现在同样的输入 → 同样的 ref。
sha256_hex() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 | awk '{print $1}'
  else echo "❌ 需要 sha256sum 或 shasum 来推导 refTxHash，或显式传 --ref" >&2; exit 1
  fi
}

if [[ -z "$REF" ]]; then
  DIGEST=$(printf '%s|%s|%s|%s|%s' "$ENV_NAME" "$ACCT" "$MICRO" "$TOKEN_ID" "$NOTE" | sha256_hex)
  REF="MC-${ACCT}-${DIGEST:0:16}"
  REF_SOURCE="确定性推导(重跑幂等)"
else
  REF_SOURCE="命令行显式指定"
fi

TARGET_HOST="${BASE#*://}"
TARGET_HOST="${TARGET_HOST%%/*}"

# ── 确认（参考 scripts/cleanup-prod-test-data.sh 的做法）─────────────────────
echo "=========================================="
echo " 环境        : ${ENV_NAME}"
echo " 目标主机    : ${TARGET_HOST}"
echo " 接口        : ${BASE}/api/musd/manual-credit"
echo " 账户        : ${ACCT}"
echo " 金额        : ${USDC} USDC (${MICRO} 微单位)"
echo " 币种/链     : ${TOKEN_ID} / ${CHAIN_ID}"
echo " 备注        : ${NOTE}"
echo " refTxHash   : ${REF}  [${REF_SOURCE}]"
echo "=========================================="

if [[ "$AUTO_YES" != "1" ]]; then
  if [[ "$ENV_NAME" == "prod" ]]; then
    echo "⚠️  这是【生产环境】，会给真实用户账户上真金白银。"
  fi
  read -r -p "确认执行充值? [y/N] " CONFIRM
  if [[ "$CONFIRM" != "y" && "$CONFIRM" != "Y" ]]; then
    echo "已取消。"
    exit 0
  fi
fi

echo "→ 充值账户=${ACCT}  金额=${USDC} USDC (${MICRO} 微单位)  ref=${REF}"

RESP=$(curl -s -m 120 -X POST "${BASE}/api/musd/manual-credit" \
  -H "X-API-Key: ${KEY}" -H 'Content-Type: application/json' \
  -d "{\"tradeAccountId\":\"${ACCT}\",\"amount\":\"${MICRO}\",\"refTxHash\":\"${REF}\",\"tokenId\":\"${TOKEN_ID}\",\"chainId\":\"${CHAIN_ID}\",\"note\":\"${NOTE}\"}")

echo "$RESP"

# 简单判定结果
if echo "$RESP" | grep -q '"alreadyDone":true'; then
  # ref 是确定性的，命中幂等说明「这笔早就充过了」，不是失败，不要重跑
  echo "ℹ️  命中幂等(refTxHash=${REF} 已处理过),本次未重复充值 —— 这笔之前已经充成功了。"
  echo "   若确实要再充一笔同额的,请显式传一个不同的 --ref。"
  exit 0
elif echo "$RESP" | grep -q '"success":true'; then
  echo "✅ 充值成功。"
else
  echo "❌ 充值失败,见上方返回。" >&2
  exit 1
fi
