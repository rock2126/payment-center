#!/usr/bin/env bash
# =============================================================================
# setup.sh — 宿主机（Parent EC2）环境一键初始化脚本
# 适用系统：Amazon Linux 2023
# 执行方式：chmod +x setup.sh && ./setup.sh
# =============================================================================
set -euo pipefail

# ── 终端颜色 ─────────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
info()  { echo -e "${GREEN}[INFO]${NC}  $*"; }
warn()  { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error() { echo -e "${RED}[ERROR]${NC} $*"; exit 1; }

# ── 检查是否运行在支持 Nitro 的实例上 ────────────────────────────────────────
check_instance() {
    local instance_type
    instance_type=$(curl -s --max-time 3 \
        http://169.254.169.254/latest/meta-data/instance-type 2>/dev/null || true)

    if [[ -z "$instance_type" ]]; then
        warn "无法获取实例类型（可能不在 EC2 环境中），继续安装..."
        return
    fi

    # 支持 Nitro Enclave 的主要实例族
    local family
    family=$(echo "$instance_type" | grep -oP '^[a-z][0-9]+' || true)
    local supported="c5 c6 c6a c7 m5 m6 m6a m7 r5 r6 r6a r7 p3 i3en"

    if echo "$supported" | grep -qw "$family"; then
        info "实例类型: $instance_type（支持 Nitro Enclave）"
    else
        warn "实例类型: $instance_type 可能不支持 Nitro Enclave"
        warn "支持的实例族：$supported 等"
        warn "请确认在 AWS 控制台启动时已勾选「Nitro Enclave: 启用」"
    fi
}

# ── 安装系统软件包 ──────────────────────────────────────────────────────────────
install_packages() {
    info "更新软件包索引..."
    sudo dnf update -y --quiet

    info "安装 Nitro Enclaves CLI..."
    sudo dnf install -y \
        aws-nitro-enclaves-cli \
        aws-nitro-enclaves-cli-devel \
        docker \
        python3 \
        python3-pip \
        jq

    info "安装 Python 依赖..."
    pip3 install --user boto3 cryptography
}

# ── 用户组配置 ────────────────────────────────────────────────────────────────
configure_groups() {
    info "将 $USER 加入 ne（enclave）用户组..."
    sudo usermod -aG ne "$USER"

    info "将 $USER 加入 docker 用户组..."
    sudo usermod -aG docker "$USER"

    warn "用户组变更需重新登录后才能生效！"
}

# ── Enclave 资源分配配置 ────────────────────────────────────────────────
configure_allocator() {
    local cfg="/etc/nitro_enclaves/allocator.yaml"
    info "配置 Nitro Enclave 资源分配（$cfg）..."

    sudo tee "$cfg" > /dev/null <<'YAML'
---
# Enclave 资源分配配置
# 注意：分配给 Enclave 的 vCPU 数量必须为偶数且 >= 2
# 分配给 Enclave 的 vCPU 数量（从宿主机隔离）
cpu_count: 2
# 分配给 Enclave 的内存大小（MiB），需足以容纳 EIF 镜像及应用程序
memory_mib: 4096
YAML

    info "启动 nitro-enclaves-allocator 服务..."
    sudo systemctl enable --now nitro-enclaves-allocator.service

    info "启动 Docker 服务..."
    sudo systemctl enable --now docker.service
}

# ── 安装验证 ──────────────────────────────────────────────────────────────────
verify_install() {
    info "验证 nitro-cli 安装..."
    if command -v nitro-cli &>/dev/null; then
        nitro-cli --version
    else
        error "nitro-cli 安装失败"
    fi

    info "验证 /dev/nitro_enclaves 设备节点..."
    if [[ -c /dev/nitro_enclaves ]]; then
        info "/dev/nitro_enclaves 存在（驱动已加载）"
    else
        error "/dev/nitro_enclaves 不存在。请确认：
  1. 实例类型支持 Nitro
  2. 启动时已勾选 Nitro Enclave"
    fi
}

# ── 主流程 ────────────────────────────────────────────────────────────────────
main() {
    echo "========================================================"
    echo "  Nitro Enclave 宿主机环境初始化"
    echo "========================================================"

    check_instance
    install_packages
    configure_groups
    configure_allocator
    verify_install

    echo ""
    echo "========================================================"
    info "环境初始化完成！请＊重新登录＊后继续以下步骤："
    echo "========================================================"
    cat <<'STEPS'

步骤 1：构建 Enclave Docker 镜像
  cd nitro-enclave/enclave
  docker build -t my-enclave-app .

步骤 2：转换为 EIF 并获取 PCR0
  nitro-cli build-enclave \
    --docker-uri my-enclave-app:latest \
    --output-file my-app.eif
  # 复制输出中的 PCR0 值（SHA384 哈希）

步骤 3：将 PCR0 填入 KMS Key Policy
  # 参考 README.md 中的 Policy JSON
  # kms:RecipientAttestation:ImageSha384 = <PCR0 值>

步骤 4：配置环境变量
  export KMS_KEY_ID="alias/your-key-or-arn"
  export AWS_REGION="us-east-1"

步骤 5：启动 Enclave
  nitro-cli run-enclave \
    --eif my-app.eif \
    --memory 4096 \
    --cpu-count 2 \
    --enclave-cid 16

步骤 6：运行 Parent 应用程序
  export ENCLAVE_CID=16
  python3 nitro-enclave/parent/parent.py

STEPS
}

main "$@"
