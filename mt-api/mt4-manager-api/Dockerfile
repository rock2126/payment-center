# MT4 Manager API Dockerfile
#
# MT4 的 mtmanapi.dll / mtmanapi64.dll 是 Windows-only DLL。
# 必须在 Windows 容器中运行，或在 Wine 模拟环境中运行。
#
# 生产环境推荐使用 Windows Server Core 容器:
#   mcr.microsoft.com/windows/servercore:ltsc2022
#
# 开发/测试阶段可在 Linux 上直接运行时跳過 DLL 相关功能。

# ── 阶段 1: 依赖构建 ──────────────────────────────────────────────────────
FROM python:3.11-slim AS builder

WORKDIR /build

# 安装构建工具
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir --prefix=/install -r requirements.txt

# 生成 proto stubs
COPY proto/ proto/
RUN pip install --no-cache-dir grpcio-tools && \
    mkdir -p pb2_out && \
    for proto in proto/*.proto; do \
        python -m grpc_tools.protoc \
            -I proto \
            --python_out=pb2_out \
            --grpc_python_out=pb2_out \
            "$proto"; \
    done

# ── 阶段 2: 运行时镜像 ─────────────────────────────────────────────────────
FROM python:3.11-slim

WORKDIR /app

# 从 builder 阶段复制已安装的包
COPY --from=builder /install /usr/local

# 复制应用代码
COPY server/ /app/
# 覆盖 pb2/ 目录（使用构建阶段生成的 stubs）
COPY --from=builder /build/pb2_out/ /app/pb2/

# 保留 pb2 包的 __init__.py
RUN touch /app/pb2/__init__.py

# 创建非 root 用户
RUN groupadd -r mt4 && useradd -r -g mt4 mt4
USER mt4

EXPOSE 9001

# MT4 DLL 路径 (Windows 环境变量，在 Linux+Wine 环境下需要额外配置)
ENV MT4_DLL_PATH="" \
    MT4_ACCESS_SERVER="localhost" \
    MT4_PORT="443" \
    MANAGER_LOGIN="1000" \
    MANAGER_PASSWORD="" \
    MT4_POOL_MIN="1" \
    MT4_POOL_MAX="5" \
    GRPC_PORT="9001" \
    MT4_SERVICE_MODE="all" \
    MT4_PUMPING_ENABLED="false" \
    AUTH_ENABLED="false" \
    REDIS_CACHE_ENABLED="false"

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD python -c "\
import grpc; \
from grpc_health.v1 import health_pb2, health_pb2_grpc; \
ch=grpc.insecure_channel('localhost:9001'); \
stub=health_pb2_grpc.HealthStub(ch); \
resp=stub.Check(health_pb2.HealthCheckRequest(),timeout=5); \
exit(0 if resp.status==1 else 1)" || exit 1

ENTRYPOINT ["python", "-u", "server.py"]
