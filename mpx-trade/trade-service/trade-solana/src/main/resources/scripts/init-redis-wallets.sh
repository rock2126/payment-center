#!/bin/bash
# =============================================================================
# Cobo 钱包地址初始化脚本
# 用于初始化 Redis 中的活跃钱包地址列表
# =============================================================================

# Redis 连接配置（根据实际环境修改）
REDIS_HOST=${REDIS_HOST:-"localhost"}
REDIS_PORT=${REDIS_PORT:-6379}
REDIS_PASSWORD=${REDIS_PASSWORD:-""}
REDIS_DB=${REDIS_DB:-0}

# Redis Key
ACTIVE_WALLETS_KEY="cobo:active:wallets"

# 示例钱包地址（替换为实际的 Cobo 钱包地址）
WALLET_ADDRESSES='["your-wallet-address-1","your-wallet-address-2"]'

echo "=========================================="
echo "Cobo 钱包地址初始化"
echo "=========================================="
echo "Redis Host: $REDIS_HOST:$REDIS_PORT"
echo "Redis DB: $REDIS_DB"
echo "Key: $ACTIVE_WALLETS_KEY"
echo ""

# 构建 Redis 命令
if [ -n "$REDIS_PASSWORD" ]; then
    REDIS_CMD="redis-cli -h $REDIS_HOST -p $REDIS_PORT -a $REDIS_PASSWORD -n $REDIS_DB"
else
    REDIS_CMD="redis-cli -h $REDIS_HOST -p $REDIS_PORT -n $REDIS_DB"
fi

# 设置钱包地址列表
echo "设置钱包地址..."
$REDIS_CMD SET "$ACTIVE_WALLETS_KEY" "$WALLET_ADDRESSES"

# 验证
echo ""
echo "验证设置结果:"
$REDIS_CMD GET "$ACTIVE_WALLETS_KEY"

echo ""
echo "=========================================="
echo "初始化完成！"
echo "=========================================="

# 使用说明
cat << 'EOF'

使用说明:
---------
1. 修改 WALLET_ADDRESSES 变量为实际的 Cobo 钱包地址 JSON 数组
2. 设置 Redis 连接环境变量（可选）:
   export REDIS_HOST="your-redis-host"
   export REDIS_PORT=6379
   export REDIS_PASSWORD="your-password"
3. 运行脚本:
   ./init-redis-wallets.sh

或者通过 Java 代码初始化:
   bladeRedis.set("cobo:active:wallets", "[\"address1\",\"address2\"]");

EOF
