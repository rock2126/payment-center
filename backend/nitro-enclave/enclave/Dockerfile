# ── 第一阶段：安装 Python 依赖 ──────────────────────────────────────────────
FROM python:3.11-slim AS base

WORKDIR /app

# 安装 cryptography 所需的 C 编译工具（slim 镜像默认不含）
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        gcc libffi-dev && \
    rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# ── 第二阶段（可选）：编译 kmstool_enclave_cli（Attestation 模式所需）────────────────────
# 若使用 IAM 模式（默认），可跳过此阶段，直接使用 base stage。
#
# FROM public.ecr.aws/amazonlinux/amazonlinux:2 AS kmstool-builder
# RUN yum install -y \
#         git cmake3 gcc openssl-devel \
#         aws-nitro-enclaves-sdk-c-devel && \
#     git clone https://github.com/aws/aws-nitro-enclaves-sdk-c.git /sdk && \
#     cmake3 -S /sdk -B /sdk/build \
#           -DCMAKE_BUILD_TYPE=Release && \
#     cmake3 --build /sdk/build --target kmstool_enclave_cli

# ── 最终镜像 ────────────────────────────────────────────────────────────────
FROM base AS final

WORKDIR /app

# （Attestation 模式）从 builder 阶段复制工具二进制文件
# COPY --from=kmstool-builder /sdk/build/kmstool_enclave_cli ./kmstool_enclave_cli

COPY app.py .

# ── 环境变量默认值（可在 nitro-cli run-enclave 时通过 --env 覆盖）───────────
ENV AWS_REGION=us-east-1
ENV USE_ATTESTATION=false
ENV VSOCK_LISTEN_PORT=5000
ENV KMS_PROXY_VSOCK_PORT=8000
ENV BRIDGE_LOCAL_PORT=8001

# Enclave 运行时无 root CA bundle，设为空以使 boto3 使用内置 certifi
ENV AWS_CA_BUNDLE=""

CMD ["python3", "app.py"]
