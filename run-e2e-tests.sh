#!/bin/bash

# ================================================================
# Solana Memo 上链 E2E 测试脚本
# ================================================================
# 用法:
#   ./run-e2e-tests.sh          # 运行 mock 测试
#   ./run-e2e-tests.sh --real   # 运行真实 E2E 测试
#   ./run-e2e-tests.sh --all    # 运行所有测试
# ================================================================

set -e

# 颜色输出
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# 脚本目录
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
BACKEND_DIR="$PROJECT_ROOT/backend"
JAVA_DIR="$PROJECT_ROOT/mpx-trade"

echo -e "${BLUE}========================================${NC}"
echo -e "${BLUE}  Solana Memo 上链 E2E 测试${NC}"
echo -e "${BLUE}========================================${NC}"

# 解析参数
REAL_E2E=false
RUN_ALL=false

while [[ $# -gt 0 ]]; do
    case $1 in
        --real)
            REAL_E2E=true
            shift
            ;;
        --all)
            RUN_ALL=true
            REAL_E2E=true
            shift
            ;;
        *)
            echo -e "${RED}未知参数: $1${NC}"
            exit 1
            ;;
    esac
done

# ==================== Backend 测试 ====================

run_backend_tests() {
    echo -e "\n${YELLOW}>>> 运行 Backend (TypeScript) 测试...${NC}"
    
    cd "$BACKEND_DIR"
    
    if [ "$REAL_E2E" = true ]; then
        echo -e "${GREEN}🔥 启用真实 E2E 测试${NC}"
        REAL_E2E=true npm test -- solana-memo-e2e --reporter=verbose
    else
        echo -e "${GREEN}📦 运行 Mock 测试${NC}"
        npm test -- solana-memo-e2e --reporter=verbose
    fi
    
    echo -e "${GREEN}✅ Backend 测试完成${NC}"
}

# ==================== Java 测试 ====================

run_java_tests() {
    echo -e "\n${YELLOW}>>> 运行 Java 测试...${NC}"
    
    cd "$JAVA_DIR"
    
    if [ "$REAL_E2E" = true ]; then
        echo -e "${GREEN}🔥 启用真实 E2E 测试${NC}"
        REAL_E2E=true mvn test -pl trade-service/trade-solana -Dtest=SolanaMemoE2ETest -q
    else
        echo -e "${GREEN}📦 运行 Mock 测试${NC}"
        mvn test -pl trade-service/trade-solana -Dtest=SolanaMemoE2ETest -q
    fi
    
    echo -e "${GREEN}✅ Java 测试完成${NC}"
}

# ==================== 主流程 ====================

echo -e "\n${BLUE}测试模式: ${NC}"
if [ "$REAL_E2E" = true ]; then
    echo -e "${GREEN}  🔥 真实 E2E 测试（将发送真实交易到 Solana）${NC}"
else
    echo -e "${GREEN}  📦 Mock 测试（不发送真实交易）${NC}"
fi

# 运行测试
echo -e "\n${BLUE}----------------------------------------${NC}"
run_backend_tests

echo -e "\n${BLUE}----------------------------------------${NC}"
run_java_tests

# ==================== 总结 ====================

echo -e "\n${BLUE}========================================${NC}"
echo -e "${GREEN}🎉 所有测试完成!${NC}"
echo -e "${BLUE}========================================${NC}"

if [ "$REAL_E2E" = true ]; then
    echo -e "${YELLOW}提示: 真实 E2E 测试已发送交易到 Solana${NC}"
    echo -e "${YELLOW}      可以在 Solscan 上查看交易详情${NC}"
fi
