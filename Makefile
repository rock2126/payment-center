# MPX Trade 项目 Makefile
# 用于编译 Solana 交易服务

.PHONY: all clean install package help solana test docker-build bladex

# 默认目标
.DEFAULT_GOAL := help

# Java 17 配置
export JAVA_HOME := /Users/jong-un/.sdkman/candidates/java/17.0.9-zulu
export PATH := $(JAVA_HOME)/bin:$(PATH)

# Maven 配置
MVN := mvn
MVN_SETTINGS := -s .mvn/settings.xml
MVN_OPTS := -Dmaven.test.skip=true
MVN_PARALLEL := -T 4C

# 项目版本
VERSION := 4.6.0.RELEASE

# 颜色输出
GREEN := \033[0;32m
YELLOW := \033[0;33m
RED := \033[0;31m
NC := \033[0m # No Color

# ==================== 帮助信息 ====================
help: ## 显示帮助信息
	@echo "$(GREEN)MPX Trade 项目编译工具$(NC)"
	@echo ""
	@echo "$(YELLOW)可用命令：$(NC)"
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  $(GREEN)%-20s$(NC) %s\n", $$1, $$2}'
	@echo ""
	@echo "$(YELLOW)编译命令：$(NC)"
	@echo "  make all               # 编译整个 mpx-trade 项目（含 bladex）"
	@echo "  make bladex            # 仅编译 bladex-framework 框架"
	@echo "  make solana            # 编译 mpx-trade（自动编译 bladex）"
	@echo ""

# ==================== 完整编译 ====================
all: check-env install ## 编译整个 mpx-trade 项目
	@echo "$(GREEN)✅ mpx-trade 编译完成！$(NC)"

# ==================== 环境检查 ====================
check-env: ## 检查编译环境
	@echo "$(YELLOW)>>> 检查编译环境...$(NC)"
	@java -version
	@echo ""
	@$(MVN) -version
	@echo ""

# ==================== 编译 bladex-framework ====================
bladex: check-env ## 编译 bladex-framework 框架
	@echo "$(YELLOW)>>> 编译 bladex-framework...$(NC)"
	@cd bladex-framework && $(MVN) clean install $(MVN_OPTS) -s ../.mvn/settings.xml
	@echo "$(GREEN)✅ bladex-framework 编译完成$(NC)"
	@echo ""

# ==================== 编译 mpx-trade ====================
solana: bladex ## 编译 mpx-trade 项目（依赖 bladex）
	@echo "$(YELLOW)>>> 编译 mpx-trade...$(NC)"
	@cd mpx-trade && $(MVN) clean install $(MVN_OPTS) -s ../.mvn/settings.xml
	@echo "$(GREEN)✅ mpx-trade 编译完成$(NC)"
	@echo ""

# ==================== 根项目编译 ====================
install: solana ## 编译并安装所有模块到本地仓库
	@echo "$(GREEN)✅ 所有模块编译完成$(NC)"
	@echo ""

# ==================== 仅打包不安装 ====================
package: check-env ## 仅打包，不安装到本地仓库
	@echo "$(YELLOW)>>> 打包 mpx-trade...$(NC)"
	@cd mpx-trade && $(MVN) clean package $(MVN_OPTS) -s ../.mvn/settings.xml $(MVN_PARALLEL)
	@echo "$(GREEN)✅ 打包完成$(NC)"

# ==================== 分模块编译 ====================
trade-service-api: ## 编译 trade-service-api 模块
	@echo "$(YELLOW)>>> 编译 trade-service-api...$(NC)"
	@cd mpx-trade/trade-service-api && $(MVN) clean install $(MVN_OPTS) -s ../../.mvn/settings.xml

trade-service: ## 编译 trade-service 模块
	@echo "$(YELLOW)>>> 编译 trade-service...$(NC)"
	@cd mpx-trade/trade-service && $(MVN) clean install $(MVN_OPTS) -s ../../.mvn/settings.xml

# ==================== 清理 ====================
clean: ## 清理所有编译产物
	@echo "$(YELLOW)>>> 清理 mpx-trade...$(NC)"
	@cd mpx-trade && $(MVN) clean -s ../.mvn/settings.xml
	@echo "$(GREEN)✅ 清理完成$(NC)"

clean-all: ## 清理所有编译产物（包括 target 目录）
	@echo "$(YELLOW)>>> 深度清理...$(NC)"
	@find mpx-trade -type d -name "target" -exec rm -rf {} + 2>/dev/null || true
	@echo "$(GREEN)✅ 深度清理完成$(NC)"

# ==================== 测试 ====================
test: ## 运行所有测试
	@echo "$(YELLOW)>>> 运行测试...$(NC)"
	@cd mpx-trade && $(MVN) test -s ../.mvn/settings.xml

# ==================== Docker 相关 ====================
docker-build: ## 构建 Docker 镜像
	@echo "$(YELLOW)>>> 构建 Docker 镜像...$(NC)"
	@cd mpx-trade && $(MVN) clean package docker:build -Ddocker.namespace=mpx $(MVN_SETTINGS) $(MVN_PARALLEL)
	@echo "$(GREEN)✅ Docker 镜像构建完成$(NC)"

docker-push: ## 推送 Docker 镜像到仓库
	@echo "$(YELLOW)>>> 推送 Docker 镜像...$(NC)"
	@cd mpx-trade && $(MVN) docker:push -s ../.mvn/settings.xml
	@echo "$(GREEN)✅ Docker 镜像推送完成$(NC)"

# ==================== 快速编译（开发模式） ====================
quick: ## 快速编译（跳过测试和文档）
	@echo "$(YELLOW)>>> 快速编译模式...$(NC)"
	@cd mpx-trade && $(MVN) clean install -DskipTests -Dmaven.javadoc.skip=true -s ../.mvn/settings.xml $(MVN_PARALLEL)
	@echo "$(GREEN)✅ 快速编译完成$(NC)"

incremental: ## 增量编译（不清理，仅编译变更）
	@echo "$(YELLOW)>>> 增量编译模式（不执行 clean）...$(NC)"
	@cd mpx-trade && $(MVN) install $(MVN_OPTS) -s ../.mvn/settings.xml
	@echo "$(GREEN)✅ 增量编译完成$(NC)"

# ==================== 查看编译结果 ====================
list-jars: ## 列出所有生成的 JAR 文件
	@echo "$(YELLOW)>>> 查找生成的 JAR 文件...$(NC)"
	@find mpx-trade -name "*.jar" -path "*/target/*" -not -path "*/original-*" | grep -v "\.flattened" | sort

# ==================== 版本信息 ====================
version: ## 显示项目版本信息
	@echo "$(GREEN)项目版本: $(VERSION)$(NC)"
	@echo "JDK 版本:"
	@java -version
	@echo ""
	@echo "Maven 版本:"
	@$(MVN) -version

