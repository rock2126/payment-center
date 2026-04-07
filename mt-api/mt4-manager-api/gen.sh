#!/usr/bin/env bash
# gen.sh — 从 .proto 文件生成 Python gRPC 代码
# 需要安装: pip install grpcio-tools

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROTO_DIR="${SCRIPT_DIR}/proto"
OUT_DIR="${SCRIPT_DIR}/server/pb2"

mkdir -p "${OUT_DIR}"

# 确保 __init__.py 仍然存在（生成后不应被覆盖）
INIT_FILE="${OUT_DIR}/__init__.py"

PYTHON="${PYTHON:-$(command -v python3 || command -v python)}"
echo "Using Python: ${PYTHON}"

# 检查 grpcio-tools 是否可用，尝试 uv 或直接 python
if command -v uv &>/dev/null && uv run python3 -c "import grpc_tools" 2>/dev/null; then
    RUN_CMD="uv run python3"
elif "${PYTHON}" -c "import grpc_tools" 2>/dev/null; then
    RUN_CMD="${PYTHON}"
else
    echo "ERROR: grpcio-tools not found. Install with:"
    echo "  pip install grpcio-tools"
    echo "  # or: uv pip install grpcio-tools"
    exit 1
fi

echo "Generating gRPC stubs from proto files (using: ${RUN_CMD})..."

for proto in "${PROTO_DIR}"/*.proto; do
    name=$(basename "${proto}" .proto)
    echo "  → ${name}.proto"
    ${RUN_CMD} -m grpc_tools.protoc \
        -I "${PROTO_DIR}" \
        --python_out="${OUT_DIR}" \
        --grpc_python_out="${OUT_DIR}" \
        --pyi_out="${OUT_DIR}" \
        "${proto}"
done

# 恢复 __init__.py（protoc 不生成，但确保目录是包）
if [[ ! -f "${INIT_FILE}" ]]; then
    echo '"""Auto-generated pb2 package"""' > "${INIT_FILE}"
fi

echo ""
echo "Done. Generated files in ${OUT_DIR}:"
ls -1 "${OUT_DIR}"/ | grep -E '\.(py|pyi)$' | sort
