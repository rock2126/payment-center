# MPX Trade 项目 Makefile
# 用于编译 Solana 交易服务

.PHONY: all clean install package help solana test docker-build bladex deploy upload restart ssh logs mysql mysql-sql deploy-prod deploy-only-prod upload-prod restart-prod ssh-prod logs-prod

# 默认目标
.DEFAULT_GOAL := help

# Java 配置（macOS Homebrew OpenJDK 17）
export JAVA_HOME := /opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
export PATH := $(JAVA_HOME)/bin:$(PATH)

# Maven 配置
MVN := mvn
MVN_SETTINGS := -s .mvn/settings.xml
MVN_OPTS := -Dmaven.test.skip=true
MVN_PARALLEL := -T 4C

# 项目版本Makefiele
VERSION := 4.6.0.RELEASE

# 远程服务器配置（测试环境）
REMOTE_HOST   := ubuntu@95.40.93.57
REMOTE_KEY    := $(CURDIR)/mullet-test-solana.pem
REMOTE_DIR    := /home/ubuntu/docker-compose
JAR_SRC       := mpx-trade/trade-service/trade-solana/target/trade-solana.jar
JAR_REMOTE    := $(REMOTE_DIR)/trade-solana/trade-solana.jar
SSH_PROXY     := -o ProxyCommand="nc -X connect -x 127.0.0.1:7890 %h %p"
SSH_CMD       := ssh -i $(REMOTE_KEY) -o StrictHostKeyChecking=no $(SSH_PROXY)
SCP_CMD       := scp -i $(REMOTE_KEY) -o StrictHostKeyChecking=no $(SSH_PROXY)

# MySQL 配置（测试环境，从测试服务器 SSH 后访问；来源 misc/Server-Access.md）
MYSQL_HOST    := 172.31.34.192
MYSQL_PORT    := 3306
MYSQL_DB      := test_mullet
MYSQL_USER    := solana001
MYSQL_PASS    := 9rjp6naQNucCKmgccL7q
MYSQL_CMD     := $(SSH_CMD) $(REMOTE_HOST) "mysql -h $(MYSQL_HOST) -P $(MYSQL_PORT) -u $(MYSQL_USER) -p'$(MYSQL_PASS)' $(MYSQL_DB)"

# 远程服务器配置（生产环境 mullet-hk-solana-prod-001, i-0d7f97c11741fd31b, 内网 10.10.40.13）
PROD_HOST     := ubuntu@95.41.55.195
PROD_KEY      := $(CURDIR)/mullet-prod-solana.pem
PROD_DIR      := /home/ubuntu/docker-compose
PROD_JAR      := $(PROD_DIR)/trade-solana/trade-solana.jar
PROD_SSH_CMD  := ssh -i $(PROD_KEY) -o StrictHostKeyChecking=no
PROD_SCP_CMD  := scp -i $(PROD_KEY) -o StrictHostKeyChecking=no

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
	@echo "$(YELLOW)部署命令：$(NC)"
	@echo "  make deploy            # 编译 + 上传 JAR + 重启远程容器"
	@echo "  make deploy-only       # 上传已有 JAR + 重启（跳过编译）"
	@echo "  make upload            # 仅上传 JAR"
	@echo "  make restart           # 仅重启远程容器"
	@echo "  make ssh               # SSH 连接到远程服务器"
	@echo "  make logs              # 查看远程容器日志"
	@echo ""
	@echo "$(YELLOW)数据库命令（测试环境 MySQL，经 SSH 隧道访问）：$(NC)"
	@echo "  make mysql             # 打开测试 MySQL（test_mullet）交互终端"
	@echo "  make mysql-sql SQL='...'   # 直接执行 SQL（如: make mysql-sql SQL='SELECT id, trade_account_id, amount FROM trade_solana_sync WHERE id=938;'）"
	@echo ""
	@echo "$(YELLOW)生产环境命令（mullet-hk-solana-prod-001, 95.41.55.195）：$(NC)"
	@echo "  make deploy-prod       # 编译 + 上传 JAR + 重启生产容器"
	@echo "  make deploy-only-prod  # 上传已有 JAR + 重启生产（跳过编译）"
	@echo "  make upload-prod       # 仅上传 JAR 到生产"
	@echo "  make restart-prod      # 仅重启生产容器"
	@echo "  make ssh-prod          # SSH 连接到生产服务器"
	@echo "  make logs-prod         # 查看生产容器日志"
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

# ==================== 远程部署 ====================
deploy: solana upload restart ## 编译 + 上传 JAR + 重启远程容器
	@echo "$(GREEN)✅ 部署完成！$(NC)"

deploy-only: upload restart ## 仅上传已有 JAR + 重启（不重新编译）
	@echo "$(GREEN)✅ 部署完成！$(NC)"

upload: ## 仅上传 JAR 到远程服务器（不编译、不重启）
	@echo "$(YELLOW)>>> 上传 JAR 到远程服务器...$(NC)"
	@chmod 600 $(REMOTE_KEY)
	@test -f $(JAR_SRC) || (echo "$(RED)❌ JAR 不存在，请先执行 make solana$(NC)" && exit 1)
	@LOCAL_MD5=$$(md5 -q $(JAR_SRC)); \
	LOCAL_SIZE=$$(wc -c < $(JAR_SRC) | tr -d ' '); \
	echo "  本地 JAR: $$LOCAL_SIZE 字节, MD5=$$LOCAL_MD5"; \
	echo "$(YELLOW)  上传中（传到临时文件，校验后再替换）...$(NC)"; \
	$(SCP_CMD) $(JAR_SRC) $(REMOTE_HOST):$(JAR_REMOTE).tmp; \
	REMOTE_MD5=$$($(SSH_CMD) $(REMOTE_HOST) "md5sum $(JAR_REMOTE).tmp | awk '{print \$$1}'"); \
	REMOTE_SIZE=$$($(SSH_CMD) $(REMOTE_HOST) "wc -c < $(JAR_REMOTE).tmp | tr -d ' '"); \
	echo "  远程 JAR: $$REMOTE_SIZE 字节, MD5=$$REMOTE_MD5"; \
	if [ "$$LOCAL_MD5" != "$$REMOTE_MD5" ] || [ "$$LOCAL_SIZE" != "$$REMOTE_SIZE" ]; then \
		$(SSH_CMD) $(REMOTE_HOST) "rm -f $(JAR_REMOTE).tmp"; \
		echo "$(RED)❌ MD5 校验失败！本地=$$LOCAL_MD5 远程=$$REMOTE_MD5$(NC)"; \
		exit 1; \
	fi; \
	$(SSH_CMD) $(REMOTE_HOST) "mv $(JAR_REMOTE).tmp $(JAR_REMOTE)"; \
	echo "$(GREEN)✅ JAR 完整上传并校验通过（$$LOCAL_SIZE 字节）$(NC)"

restart: ## 重启远程 trade-solana 容器
	@echo "$(YELLOW)>>> 重启远程 trade-solana 容器...$(NC)"
	@chmod 600 $(REMOTE_KEY)
	@$(SSH_CMD) $(REMOTE_HOST) "cd $(REMOTE_DIR) && docker-compose restart trade-solana"
	@echo "$(GREEN)✅ 容器重启完成$(NC)"

ssh: ## SSH 连接到远程服务器
	@chmod 600 $(REMOTE_KEY)
	$(SSH_CMD) $(REMOTE_HOST)

logs: ## 查看远程容器实时日志（Ctrl+C 退出）
	@chmod 600 $(REMOTE_KEY)
	$(SSH_CMD) $(REMOTE_HOST) "cd $(REMOTE_DIR) && docker-compose logs -f --tail=200 trade-solana"

mysql: ## 打开测试 MySQL（test_mullet）交互终端
	@chmod 600 $(REMOTE_KEY)
	@echo "$(YELLOW)>>> 连接测试 MySQL $(MYSQL_HOST):$(MYSQL_PORT)/$(MYSQL_DB) ...$(NC)"
	$(SSH_CMD) $(REMOTE_HOST) "mysql -h $(MYSQL_HOST) -P $(MYSQL_PORT) -u $(MYSQL_USER) -p'$(MYSQL_PASS)' $(MYSQL_DB)"

mysql-sql: ## 直接执行 SQL（用法: make mysql-sql SQL='SELECT * FROM trade_solana_sync WHERE id=938;'）
	@chmod 600 $(REMOTE_KEY)
	@$(SSH_CMD) $(REMOTE_HOST) "mysql -h $(MYSQL_HOST) -P $(MYSQL_PORT) -u $(MYSQL_USER) -p'$(MYSQL_PASS)' $(MYSQL_DB) -e '$(SQL)'"

# ==================== 生产环境（prod）====================
deploy-prod: solana upload-prod restart-prod ## 编译 + 上传 JAR + 重启生产容器
	@echo "$(GREEN)✅ 生产部署完成！$(NC)"

deploy-only-prod: upload-prod restart-prod ## 仅上传已有 JAR + 重启生产容器（不重新编译）
	@echo "$(GREEN)✅ 生产部署完成！$(NC)"

upload-prod: ## 仅上传 JAR 到生产服务器（不编译、不重启）
	@echo "$(YELLOW)>>> 上传 JAR 到生产服务器...$(NC)"
	@chmod 600 $(PROD_KEY)
	@test -f $(JAR_SRC) || (echo "$(RED)❌ JAR 不存在，请先执行 make solana$(NC)" && exit 1)
	@LOCAL_MD5=$$(md5 -q $(JAR_SRC)); \
	LOCAL_SIZE=$$(wc -c < $(JAR_SRC) | tr -d ' '); \
	echo "  本地 JAR: $$LOCAL_SIZE 字节, MD5=$$LOCAL_MD5"; \
	echo "$(YELLOW)  上传中（传到临时文件，校验后再替换）...$(NC)"; \
	$(PROD_SCP_CMD) $(JAR_SRC) $(PROD_HOST):$(PROD_JAR).tmp; \
	REMOTE_MD5=$$($(PROD_SSH_CMD) $(PROD_HOST) "md5sum $(PROD_JAR).tmp | awk '{print \$$1}'"); \
	REMOTE_SIZE=$$($(PROD_SSH_CMD) $(PROD_HOST) "wc -c < $(PROD_JAR).tmp | tr -d ' '"); \
	echo "  远程 JAR: $$REMOTE_SIZE 字节, MD5=$$REMOTE_MD5"; \
	if [ "$$LOCAL_MD5" != "$$REMOTE_MD5" ] || [ "$$LOCAL_SIZE" != "$$REMOTE_SIZE" ]; then \
		$(PROD_SSH_CMD) $(PROD_HOST) "rm -f $(PROD_JAR).tmp"; \
		echo "$(RED)❌ MD5 校验失败！本地=$$LOCAL_MD5 远程=$$REMOTE_MD5$(NC)"; \
		exit 1; \
	fi; \
	$(PROD_SSH_CMD) $(PROD_HOST) "mv $(PROD_JAR).tmp $(PROD_JAR)"; \
	echo "$(GREEN)✅ JAR 完整上传并校验通过（$$LOCAL_SIZE 字节）$(NC)"

restart-prod: ## 重启生产 trade-solana 容器
	@echo "$(YELLOW)>>> 重启生产 trade-solana 容器...$(NC)"
	@chmod 600 $(PROD_KEY)
	@$(PROD_SSH_CMD) $(PROD_HOST) "cd $(PROD_DIR) && docker compose restart trade-solana"
	@echo "$(GREEN)✅ 容器重启完成$(NC)"

ssh-prod: ## SSH 连接到生产服务器
	@chmod 600 $(PROD_KEY)
	$(PROD_SSH_CMD) $(PROD_HOST)

logs-prod: ## 查看生产容器实时日志（Ctrl+C 退出）
	@chmod 600 $(PROD_KEY)
	$(PROD_SSH_CMD) $(PROD_HOST) "cd $(PROD_DIR) && docker compose logs -f --tail=200 trade-solana"

