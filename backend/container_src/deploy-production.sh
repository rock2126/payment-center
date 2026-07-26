#!/bin/bash
set -e

# Mars V2 Substreams 生产部署脚本
# 支持两种部署方式：PostgreSQL Sink 和 Docker

echo "🚀 Mars V2 Substreams 生产部署"
echo "================================"

# 颜色定义
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# 配置 - Mars Program 部署 slot: 376601697 (Oct 30, 2025)
START_BLOCK=${START_BLOCK:-376601697}
DEPLOYMENT_TYPE=${1:-"postgres"}  # postgres, docker

# 检查环境
check_environment() {
    echo "📋 检查部署环境..."
    
    # 检查 .env.substreams
    if [ ! -f ".env.substreams" ]; then
        echo -e "${RED}❌ 错误：未找到 .env.substreams${NC}"
        echo "请复制 .env.substreams.example 并配置:"
        echo "  cp .env.substreams.example .env.substreams"
        echo "  nano .env.substreams"
        exit 1
    fi
    
    # 使用 set -a 自动 export 所有变量
    set -a
    source .env.substreams
    set +a
    
    # 检查必要的环境变量
    if [ -z "$SUBSTREAMS_ENDPOINT" ]; then
        echo -e "${RED}❌ 错误：未设置 SUBSTREAMS_ENDPOINT${NC}"
        exit 1
    fi
    
    if [ -z "$SUBSTREAMS_API_KEY" ] || [ "$SUBSTREAMS_API_KEY" = "your_api_key_here" ]; then
        echo -e "${RED}❌ 错误：未设置有效的 SUBSTREAMS_API_KEY${NC}"
        echo "请访问 https://app.streamingfast.io/ 获取 API Key"
        exit 1
    fi
    
    if [ "$DEPLOYMENT_TYPE" = "postgres" ]; then
        if [ -z "$SUBSTREAMS_SINK_POSTGRES_DSN" ]; then
            echo -e "${RED}❌ 错误：未设置 SUBSTREAMS_SINK_POSTGRES_DSN${NC}"
            exit 1
        fi
    fi
    
    echo -e "${GREEN}✅ 环境检查通过${NC}"
}

# 检查工具
check_tools() {
    echo ""
    echo "🔧 检查必要工具..."
    
    if ! command -v substreams &> /dev/null; then
        echo -e "${RED}❌ 错误：未安装 substreams CLI${NC}"
        # 不要用 `curl … | bash`：无版本、无校验、直接以当前用户执行远端脚本。
        # 用固定版本的 release tarball + checksums.txt 校验。
        echo "安装命令（固定版本 + 校验和）:"
        echo "  V=v1.16.6; A=\$(uname -m | sed 's/aarch64/arm64/')"
        echo "  curl -fsSL -O https://github.com/streamingfast/substreams/releases/download/\$V/substreams_linux_\$A.tar.gz"
        echo "  curl -fsSL -O https://github.com/streamingfast/substreams/releases/download/\$V/checksums.txt"
        echo "  sha256sum --ignore-missing -c checksums.txt"
        echo "  sudo tar -xzf substreams_linux_\$A.tar.gz -C /usr/local/bin substreams"
        exit 1
    fi
    
    SUBSTREAMS_VERSION=$(substreams --version 2>&1 | head -n1 || echo "unknown")
    echo "  substreams: $SUBSTREAMS_VERSION"
    
    if [ "$DEPLOYMENT_TYPE" = "postgres" ]; then
        if ! command -v substreams-sink-sql &> /dev/null; then
            echo -e "${RED}❌ 错误：未安装 substreams-sink-sql${NC}"
            echo "安装命令:"
            echo "  cargo install substreams-sink-sql"
            exit 1
        fi
        
        SINK_VERSION=$(substreams-sink-sql --version 2>&1 | head -n1 || echo "unknown")
        echo "  substreams-sink-sql: $SINK_VERSION"
    fi
    
    if [ "$DEPLOYMENT_TYPE" = "docker" ]; then
        if ! command -v docker &> /dev/null; then
            echo -e "${RED}❌ 错误：未安装 docker${NC}"
            exit 1
        fi
        echo "  docker: $(docker --version)"
    fi
    
    echo -e "${GREEN}✅ 工具检查完成${NC}"
}

# 构建 WASM
build_wasm() {
    echo ""
    echo "🔨 构建 WASM 模块..."
    
    cargo build --target wasm32-unknown-unknown --release
    
    WASM_FILE="target/wasm32-unknown-unknown/release/mars_vaults_substreams.wasm"
    if [ -f "$WASM_FILE" ]; then
        WASM_SIZE=$(ls -lh "$WASM_FILE" | awk '{print $5}')
        echo -e "${GREEN}✅ WASM 构建成功: $WASM_SIZE${NC}"
    else
        echo -e "${RED}❌ WASM 构建失败${NC}"
        exit 1
    fi
}

# 测试连接
test_connection() {
    echo ""
    echo "🔌 测试 Substreams 连接..."
    
    # 测试简单查询
    if substreams info substreams.yaml &> /dev/null; then
        echo -e "${GREEN}✅ Substreams 配置有效${NC}"
    else
        echo -e "${RED}❌ Substreams 配置错误${NC}"
        exit 1
    fi
    
    # 如果是 PostgreSQL 部署，测试数据库连接
    if [ "$DEPLOYMENT_TYPE" = "postgres" ]; then
        echo ""
        echo "🗄️  测试 PostgreSQL 连接..."
        
        if command -v psql &> /dev/null; then
            if psql "$SUBSTREAMS_SINK_POSTGRES_DSN" -c "SELECT version();" > /dev/null 2>&1; then
                echo -e "${GREEN}✅ PostgreSQL 连接成功${NC}"
                
                # 显示表列表
                echo ""
                echo "📋 现有 Substreams 表:"
                psql "$SUBSTREAMS_SINK_POSTGRES_DSN" -t -c "
                    SELECT table_name 
                    FROM information_schema.tables 
                    WHERE table_name LIKE 'mars_vault_%' 
                    ORDER BY table_name;
                " | sed 's/^/  /'
            else
                echo -e "${RED}❌ PostgreSQL 连接失败${NC}"
                exit 1
            fi
        else
            echo -e "${YELLOW}⚠️  未安装 psql，跳过数据库测试${NC}"
        fi
    fi
}

# 部署 PostgreSQL Sink
deploy_postgres() {
    echo ""
    echo "🚀 部署 PostgreSQL Sink (Relational Mappings)"
    echo "================================"
    
    CONFIG_FILE="substreams.yaml"
    OUTPUT_MODULE="map_vault_events"
    
    echo "配置:"
    echo "  - Manifest: $CONFIG_FILE"
    echo "  - 输出模块: $OUTPUT_MODULE"
    echo "  - 起始区块: $START_BLOCK"
    echo "  - 端点: $SUBSTREAMS_ENDPOINT"
    echo "  - 数据库: ${SUBSTREAMS_SINK_POSTGRES_DSN%%\?*}"
    echo ""
    
    read -p "确认开始部署? (y/N) " -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
        echo "部署已取消"
        exit 0
    fi
    
    echo ""
    echo "启动 PostgreSQL Sink (from-proto 方法)..."
    
    # 创建日志目录
    mkdir -p logs
    LOG_FILE="logs/substreams-postgres-$(date +%Y%m%d_%H%M%S).log"
    
    echo "使用 Relational Mappings 自动创建表结构并开始同步..."
    
    # 设置环境变量并启动 sink（后台运行）
    # 使用正确的 API Token
    if [ -z "$SUBSTREAMS_API_TOKEN" ]; then
        export SUBSTREAMS_API_TOKEN="$SUBSTREAMS_API_KEY"
    fi
    
    # 修正数据库 URL scheme (postgresql -> postgres)
    DSN="${SUBSTREAMS_SINK_POSTGRES_DSN/postgresql/postgres}"
    
    # 启动 sink（后台运行）- 使用 from-proto 方法
    substreams-sink-sql from-proto \
        "$DSN" \
        "$CONFIG_FILE" \
        "$OUTPUT_MODULE" \
        --start-block "$START_BLOCK" \
        --final-blocks-only \
        -e "$SUBSTREAMS_ENDPOINT" \
        -H "authorization: Bearer ${SUBSTREAMS_API_TOKEN}" \
        2>&1 | tee "$LOG_FILE" &
    
    SINK_PID=$!
    
    echo ""
    echo -e "${GREEN}✅ PostgreSQL Sink 已启动！${NC}"
    echo "  - PID: $SINK_PID"
    echo "  - 日志: $LOG_FILE"
    echo ""
    echo "监控命令:"
    echo "  tail -f $LOG_FILE"
    echo ""
    echo "停止命令:"
    echo "  kill $SINK_PID"
    
    # 保存 PID
    echo $SINK_PID > .substreams-sink.pid
    
    # 等待几秒查看是否成功启动
    echo ""
    echo "等待启动..."
    sleep 5
    
    if ps -p $SINK_PID > /dev/null; then
        echo -e "${GREEN}✅ Sink 运行正常${NC}"
    else
        echo -e "${RED}❌ Sink 启动失败，查看日志: $LOG_FILE${NC}"
        exit 1
    fi
}

# Docker 部署选项
deploy_docker() {
    echo ""
    echo "🐳 Docker 部署 (PostgreSQL Sink)"
    echo "================================"
    
    # 创建启动脚本
    cat > start-sink.sh << 'EOF'
#!/bin/bash
set -e

echo "🚀 Starting Substreams PostgreSQL Sink..."

substreams-sink-sql from-proto \
    "$SUBSTREAMS_SINK_POSTGRES_DSN" \
    /app/substreams.yaml \
    map_vault_events \
    --start-block "${START_BLOCK:-372182088}" \
    --final-blocks-only
EOF
    
    cat > Dockerfile.sink << 'EOF'
# ── 基础镜像：官方 Docker Hub ─────────────────────────────────────────────────
# 2026-07-26 安全修复：原来是
#   FROM docker.fxxk.io.jongun2038.win/library/rust:1.75-slim
# 一个私人域名的 registry 镜像站。控制该域名的人就能替换这个容器的所有基础层，
# 而这个容器拿到的是 vaults 的 Postgres DSN。改回官方 Docker Hub。
#
# TODO: pin by digest（离线拿不到 digest，请在有网的机器上执行后回填）
#   docker buildx imagetools inspect rust:1.75-slim
# 然后改成：FROM rust:1.75-slim@sha256:<digest>
FROM rust:1.75-slim

# 安装依赖
RUN apt-get update && apt-get install -y \
    pkg-config \
    libssl-dev \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# 安装 substreams-sink-postgres
RUN cargo install substreams-sink-postgres

# ── 安装 substreams CLI ──────────────────────────────────────────────────────
# 2026-07-26 安全修复：原来是 `curl https://substreams.streamingfast.io/install | bash`
# —— 无版本、无校验、直接把远端脚本喂给 root 的 shell。
# 改成固定版本的 release tarball + sha256 校验，与 backend/Dockerfile:71-77 的
# 版本化下载方式一致（那里用的也是 v1.16.6 / GitHub releases）。
#
# TODO: 填入 SUBSTREAMS_SHA256。离线拿不到，请执行：
#   curl -fsSL -o /tmp/s.tar.gz \
#     https://github.com/streamingfast/substreams/releases/download/v1.16.6/substreams_linux_x86_64.tar.gz
#   sha256sum /tmp/s.tar.gz
# 上游也发布了 checksums.txt，可直接取：
#   curl -fsSL https://github.com/streamingfast/substreams/releases/download/v1.16.6/checksums.txt
# 留空时下面的构建会明确报错退出（fail closed），不会装未校验的二进制。
ARG SUBSTREAMS_VERSION=v1.16.6
ARG SUBSTREAMS_ARCH=x86_64
ARG SUBSTREAMS_SHA256=""
RUN set -eux; \
    if [ -z "$SUBSTREAMS_SHA256" ]; then \
        echo "ERROR: SUBSTREAMS_SHA256 build-arg is empty. Refusing to install an unverified binary."; \
        echo "       See the TODO above for how to obtain the digest."; \
        exit 1; \
    fi; \
    url="https://github.com/streamingfast/substreams/releases/download/${SUBSTREAMS_VERSION}/substreams_linux_${SUBSTREAMS_ARCH}.tar.gz"; \
    curl -fsSL -o /tmp/substreams.tar.gz "$url"; \
    echo "${SUBSTREAMS_SHA256}  /tmp/substreams.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/substreams.tar.gz -C /usr/local/bin substreams; \
    chmod +x /usr/local/bin/substreams; \
    rm -f /tmp/substreams.tar.gz; \
    substreams --version

WORKDIR /app

# 复制配置文件
COPY substreams.yaml .
COPY target/wasm32-unknown-unknown/release/mars_vaults_substreams.wasm ./target/wasm32-unknown-unknown/release/

# 启动脚本
COPY start-sink.sh .
RUN chmod +x start-sink.sh

CMD ["./start-sink.sh"]
EOF
    
    # 2026-07-26 安全修复：原来这里把 SUBSTREAMS_API_KEY 和 Postgres DSN 直接插值成
    # 明文写进 docker-compose.yml（默认 umask，通常 644，全机可读）。
    # 改成 env_file 引用已经存在的 .env.substreams，并把它收紧到 600。
    # 注意 heredoc 用 'EOF'（带引号）→ 不做变量插值，${...} 原样留给 compose 运行时解析。
    chmod 600 .env.substreams 2>/dev/null || true
    cat > docker-compose.yml << 'EOF'
version: '3.8'

services:
  substreams-sink:
    build:
      context: .
      dockerfile: Dockerfile.sink
      args:
        # 见 Dockerfile.sink 里的 TODO：必须填上校验和，否则构建会 fail closed
        SUBSTREAMS_VERSION: v1.16.6
        SUBSTREAMS_ARCH: x86_64
        SUBSTREAMS_SHA256: "${SUBSTREAMS_SHA256:-}"
    # 机密只从这个文件读，不写进 compose 文件本身
    env_file:
      - .env.substreams
    environment:
      - START_BLOCK=${START_BLOCK:-376601697}
    restart: unless-stopped
    logging:
      driver: "json-file"
      options:
        max-size: "10m"
        max-file: "3"
    networks:
      - substreams-network

networks:
  substreams-network:
    driver: bridge
EOF
    
    echo -e "${GREEN}✅ Docker 配置已创建${NC}"
    echo ""
    echo "文件创建成功:"
    echo "  - Dockerfile.sink"
    echo "  - docker-compose.yml"
    echo "  - start-sink.sh"
    echo ""
    echo "构建并启动:"
    echo "  docker-compose build"
    echo "  docker-compose up -d"
    echo ""
    echo "查看日志:"
    echo "  docker-compose logs -f substreams-sink"
    echo ""
    echo "停止服务:"
    echo "  docker-compose down"
}

# 创建 systemd 服务
create_systemd_service() {
    echo ""
    echo "⚙️  创建 systemd 服务"
    echo "================================"
    
    SERVICE_FILE="mars-substreams-sink.service"
    ENV_DIR="/etc/mars-substreams"
    ENV_FILE="${ENV_DIR}/env"

    # ── 2026-07-26 安全修复 ──────────────────────────────────────────────────
    # 原来这里用 `Environment="SUBSTREAMS_API_KEY=..."` 把 API key 和 vaults 的
    # Postgres DSN 明文插值进 .service 文件，然后叫人 cp 到 /etc/systemd/system/。
    # 两个问题：
    #   1. 本地生成的 .service 用默认 umask（通常 644）→ 机器上任何用户都能读；
    #   2. systemd 的 Environment= 值会出现在 `systemctl show`、
    #      `/proc/<pid>/environ` 和 journal 里，非特权用户也可能看到。
    # 改成：机密写进 root-only（0600 root:root）的 EnvironmentFile，
    # unit 里只写 EnvironmentFile=<path>，不再出现任何机密字面量。
    # ─────────────────────────────────────────────────────────────────────────

    # 先在本地用 600 落一份待安装的 env 文件（umask 077 保证即使 install 不可用也不会 644）
    LOCAL_ENV_FILE="./mars-substreams.env"
    ( umask 077; cat > "$LOCAL_ENV_FILE" << EOF
# Mars Substreams Sink — systemd EnvironmentFile
# 由 deploy-production.sh 生成。含机密，权限必须是 0600 root:root。
# 绝不提交进 git（见 container_src/.gitignore / .dockerignore）。
SUBSTREAMS_ENDPOINT=$SUBSTREAMS_ENDPOINT
SUBSTREAMS_API_KEY=$SUBSTREAMS_API_KEY
SUBSTREAMS_SINK_POSTGRES_DSN=$SUBSTREAMS_SINK_POSTGRES_DSN
START_BLOCK=$START_BLOCK
EOF
    )
    chmod 600 "$LOCAL_ENV_FILE"

    # unit 文件本身不含任何机密，可以是 644
    cat > "$SERVICE_FILE" << EOF
[Unit]
Description=Mars V8 Substreams PostgreSQL Sink
After=network.target

[Service]
Type=simple
User=$USER
WorkingDirectory=$(pwd)
# 机密全部来自这个 root-only 文件，unit 里不出现任何字面量
EnvironmentFile=${ENV_FILE}
ExecStart=/usr/local/bin/substreams-sink-postgres run \\
    \$SUBSTREAMS_ENDPOINT \\
    $(pwd)/substreams.yaml \\
    \$SUBSTREAMS_SINK_POSTGRES_DSN \\
    --api-key \$SUBSTREAMS_API_KEY \\
    --start-block \$START_BLOCK \\
    --live
Restart=always
RestartSec=10

# 基础沙箱化（不需要这些权限）
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$(pwd)

[Install]
WantedBy=multi-user.target
EOF

    echo -e "${GREEN}✅ systemd 服务文件已创建: $SERVICE_FILE${NC}"
    echo -e "${GREEN}✅ EnvironmentFile 已创建(0600): $LOCAL_ENV_FILE${NC}"
    echo ""
    echo -e "${YELLOW}⚠️  $LOCAL_ENV_FILE 含 API key 与 Postgres DSN —— 安装后请删除本地副本${NC}"
    echo ""
    echo "安装服务:"
    echo "  sudo install -d -m 700 -o root -g root ${ENV_DIR}"
    echo "  sudo install -m 600 -o root -g root $LOCAL_ENV_FILE ${ENV_FILE}"
    echo "  sudo install -m 644 -o root -g root $SERVICE_FILE /etc/systemd/system/$SERVICE_FILE"
    echo "  shred -u $LOCAL_ENV_FILE 2>/dev/null || rm -f $LOCAL_ENV_FILE"
    echo "  sudo systemctl daemon-reload"
    echo "  sudo systemctl enable $SERVICE_FILE"
    echo "  sudo systemctl start mars-substreams-sink"
    echo ""
    echo "查看状态:"
    echo "  sudo systemctl status mars-substreams-sink"
    echo "  sudo journalctl -u mars-substreams-sink -f"
}

# 主部署流程
main() {
    echo "部署类型: $DEPLOYMENT_TYPE"
    echo ""
    
    check_environment
    check_tools
    build_wasm
    test_connection
    
    case "$DEPLOYMENT_TYPE" in
        postgres)
            deploy_postgres
            ;;
        docker)
            deploy_docker
            ;;
        systemd)
            create_systemd_service
            ;;
        *)
            echo -e "${RED}❌ 未知的部署类型: $DEPLOYMENT_TYPE${NC}"
            echo ""
            echo "用法: $0 [postgres|docker|systemd]"
            echo ""
            echo "部署类型:"
            echo "  postgres - PostgreSQL Sink (默认)"
            echo "  docker   - Docker 部署"
            echo "  systemd  - systemd 服务"
            exit 1
            ;;
    esac
    
    echo ""
    echo "================================"
    echo -e "${GREEN}🎉 部署完成！${NC}"
    echo ""
    echo "📊 监控仪表板:"
    echo "  - PostgreSQL: 直接查询数据库"
    echo "  - Logs: logs/ 目录"
    echo ""
    echo "🔍 验证数据:"
    echo "  psql \$SUBSTREAMS_SINK_POSTGRES_DSN -c 'SELECT COUNT(*) FROM mars_vault_deposits;'"
    echo ""
    echo "📚 文档:"
    echo "  - README.md"
    echo "  - ARCHITECTURE.md"
    echo "  - ANALYSIS_REPORT.md"
}

# 运行部署
main "$@"
