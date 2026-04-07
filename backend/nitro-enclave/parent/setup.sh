#!/usr/bin/env bash
# =============================================================================
# setup.sh — 宿主机（Parent EC2）环境一次性设定
# 适用：Amazon Linux 2023
# 执行：chmod +x setup.sh && ./setup.sh
# =============================================================================
set -euo pipefail

# ── 颜色 ─────────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
info()  { echo -e "${GREEN}[INFO]${NC}  $*"; }
warn()  { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error() { echo -e "${RED}[ERROR]${NC} $*"; exit 1; }

# ── 检查是否在支援 Nitro 的实例上执行 ────────────────────────────────────────
check_instance() {
    local instance_type
    instance_type=$(curl -s --max-time 3 \
        http://169.254.169.254/latest/meta-data/instance-type 2>/dev/null || true)

    if [[ -z "$instance_type" ]]; then
        warn "无法取得 instance type（可能不在 EC2 上），继续安装..."
        return
    fi

    # Nitro 支援的主要 instance families
    local family
    family=$(echo "$instance_type" | grep -oP '^[a-z][0-9]+' || true)
    local supported="c5 c6 c6a c7 m5 m6 m6a m7 r5 r6 r6a r7 p3 i3en"

    if echo "$supported" | grep -qw "$family"; then
        info "Instance type: $instance_type（支援 Nitro Enclave）"
    else
        warn "Instance type: $instance_type 可能不支援 Nitro Enclave"
        warn "支援清单：$supported 等系列"
        warn "请确认在 AWS 控制台启动时已勾选『Nitro Enclave: 启用』"
    fi
}

# ── 安装系统套件 ──────────────────────────────────────────────────────────────
install_packages() {
    info "更新套件清单..."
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

# ── 使用者群组 ────────────────────────────────────────────────────────────────
configure_groups() {
    info "将 $USER 加入 ne (enclave) 群组..."
    sudo usermod -aG ne "$USER"

    info "将 $USER 加入 docker 群组..."
    sudo usermod -aG docker "$USER"

    warn "群组变更需要重新登入后才能生效！"
}

# ── Enclave Allocator 资源配置 ────────────────────────────────────────────────
configure_allocator() {
    local cfg="/etc/nitro_enclaves/allocator.yaml"
    info "配置 Nitro Enclave 资源（$cfg）..."

    sudo tee "$cfg" > /dev/null <<'YAML'
---
# Enclave 资源配置
# 注意：分配给 Enclave 的 CPU 必须为偶数，且 >= 2
# 分配给 Enclave 的 vCPU 数量（从宿主机隔离）
cpu_count: 2
# 分配给 Enclave 的记忆体（MiB），至少需要够容纳 EIF + 应用程式
memory_mib: 4096
YAML

    info "启动 nitro-enclaves-allocator 服务..."
    sudo systemctl enable --now nitro-enclaves-allocator.service

    info "启动 Docker 服务..."
    sudo systemctl enable --now docker.service
}

# ── 验证安装 ──────────────────────────────────────────────────────────────────
verify_install() {
    info "验证 nitro-cli..."
    if command -v nitro-cli &>/dev/null; then
        nitro-cli --version
    else
        error "nitro-cli 安装失败"
    fi

    info "验证 /dev/nitro_enclaves..."
    if [[ -c /dev/nitro_enclaves ]]; then
        info "/dev/nitro_enclaves 存在（驱动已载入）"
    else
        error "/dev/nitro_enclaves 不存在。请确认：
  1. 实例类型支援 Nitro
  2. 启动时已勾选 Nitro Enclave"
    fi
}

# ── 主流程 ────────────────────────────────────────────────────────────────────
main() {
    echo "========================================================"
    echo "  Nitro Enclave 宿主机环境设定"
    echo "========================================================"

    check_instance
    install_packages
    configure_groups
    configure_allocator
    verify_install

    echo ""
    echo "========================================================"
    info "环境设定完成！请＊重新登入＊后继续以下步骤："
    echo "========================================================"
    cat <<'STEPS'

步骤 1：建立 Enclave Docker 镜像
  cd nitro-enclave/enclave
  docker build -t my-enclave-app .

步骤 2：转换为 EIF 并取得 PCR0
  nitro-cli build-enclave \
    --docker-uri my-enclave-app:latest \
    --output-file my-app.eif
  # 复制输出中的 PCR0 值（SHA384 hash）

步骤 3：将 PCR0 填入 KMS Key Policy
  # 参考 README.md 中的 Policy JSON
  # kms:RecipientAttestation:ImageSha384 = <PCR0 值>

步骤 4：设定环境变数
  export KMS_KEY_ID="alias/your-key-or-arn"
  export AWS_REGION="us-east-1"

步骤 5：启动 Enclave
  nitro-cli run-enclave \
    --eif my-app.eif \
    --memory 4096 \
    --cpu-count 2 \
    --enclave-cid 16

步骤 6：执行 Parent 应用程式
  export ENCLAVE_CID=16
  python3 nitro-enclave/parent/parent.py

STEPS
}

main "$@"
