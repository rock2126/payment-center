#!/usr/bin/env bash
#
# cleanup-prod-test-data.sh — 上线前一次性清理生产 D1 里的内部测试数据
#
# 背景:
#   dev/test 环境独立建库(见 wrangler.toml env.development/env.test)之前,
#   团队一直在共用生产库 d1-safeheron-database 做手测,同时 swap 通道曾长期
#   签名失败被重试循环反复打,留下大量垃圾。详见:
#   docs/DB_TEST_DATA_CLEANUP_2026-07-10.md
#
# 用法:
#   ./scripts/cleanup-prod-test-data.sh           # 交互确认后执行
#   ./scripts/cleanup-prod-test-data.sh --yes      # 跳过交互确认(CI/自动化用)
#   ./scripts/cleanup-prod-test-data.sh --db <name> # 指定其它 D1 数据库名(默认生产库)
#
# 流程:
#   1. wrangler d1 export --remote 导出完整备份到 .d1-backups/<今天日期>/
#   2. 执行 scripts/cleanup-prod-test-data.sql (DELETE FROM,不改 schema)
#   3. 抽查几张表的行数,确认清空的是空的、保留的配置表还在
#
# 说明:
#   - 只 DELETE 数据,不 DROP TABLE、不改 schema。
#   - 本机代理(HTTP_PROXY 等)会导致 wrangler 调 Cloudflare API 间歇性 fetch failed,
#     脚本内部会临时 unset 掉,不影响你 shell 里其它地方的代理设置。
#   - 备份文件几百MB到1GB,已在 .gitignore 里排除 .d1-backups/,不会被提交。
#
set -euo pipefail

DB_NAME="d1-safeheron-database"
AUTO_YES=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes|-y) AUTO_YES=1; shift ;;
    --db) DB_NAME="$2"; shift 2 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$BACKEND_DIR"

DATE_TAG="$(date +%Y-%m-%d)"
BACKUP_DIR=".d1-backups/${DATE_TAG}"
BACKUP_FILE="${BACKUP_DIR}/prod-full-backup-before-test-data-cleanup.sql"
DELETE_SQL="scripts/cleanup-prod-test-data.sql"

if [[ ! -f "$DELETE_SQL" ]]; then
  echo "❌ 找不到 $DELETE_SQL" >&2
  exit 1
fi

echo "=========================================="
echo " D1 数据库      : ${DB_NAME}"
echo " 备份将写入      : ${BACKUP_FILE}"
echo " 清理脚本        : ${DELETE_SQL}"
echo "=========================================="

if [[ "$AUTO_YES" != "1" ]]; then
  read -r -p "⚠️  即将对生产 D1 执行 DELETE 清理(已自动先备份),确认继续? [y/N] " CONFIRM
  if [[ "$CONFIRM" != "y" && "$CONFIRM" != "Y" ]]; then
    echo "已取消。"
    exit 0
  fi
fi

# 本机代理会导致 wrangler 调 Cloudflare API 间歇性 "fetch failed",临时 unset。
WRANGLER=(env -u ALL_PROXY -u all_proxy -u HTTP_PROXY -u http_proxy -u HTTPS_PROXY -u https_proxy npx wrangler)

echo "→ [1/3] 导出完整备份 …"
mkdir -p "$BACKUP_DIR"
"${WRANGLER[@]}" d1 export "$DB_NAME" --remote --output="$BACKUP_FILE"
echo "  ✅ 备份完成: $(du -h "$BACKUP_FILE" | cut -f1)  $BACKUP_FILE"

echo "→ [2/3] 执行清理 DELETE …"
"${WRANGLER[@]}" d1 execute "$DB_NAME" --remote --file "$DELETE_SQL"

# 注意:D1 对单条 compound SELECT(UNION ALL)的 term 数限制很低,超过十来个就会报
# "too many terms in compound SELECT",所以这里用分号分隔的多条独立语句,不用 UNION ALL。
"${WRANGLER[@]}" d1 execute "$DB_NAME" --remote --command "
SELECT 'users' t, COUNT(*) c FROM users;
SELECT 'api_keys', COUNT(*) FROM api_keys;
SELECT 'user_deposit_addresses', COUNT(*) FROM user_deposit_addresses;
SELECT 'ledger_events', COUNT(*) FROM ledger_events;
SELECT 'swap_orders', COUNT(*) FROM swap_orders;
SELECT 'channel_exceptions', COUNT(*) FROM channel_exceptions;
SELECT 'kv_store', COUNT(*) FROM kv_store;
SELECT 'platform_wallets (应保留)', COUNT(*) FROM platform_wallets;
SELECT 'token_configs (应保留)', COUNT(*) FROM token_configs;
SELECT 'partner_api_keys (应保留)', COUNT(*) FROM partner_api_keys;
"

echo "✅ 清理完成。备份留在 ${BACKUP_FILE},出问题可用 wrangler d1 execute --remote --file 回灌。"
