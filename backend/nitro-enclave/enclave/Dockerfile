# ── 第一階段：安裝 Python 依賴 ──────────────────────────────────────────────
FROM python:3.11-slim AS base

WORKDIR /app

# 安裝 cryptography 需要的 C 編譯工具（slim image 預設無）
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        gcc libffi-dev && \
    rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# ── 第二階段（可選）：編譯 kmstool_enclave_cli（Attestation 模式需要）───────
# 若使用 IAM 模式（預設），可跳過此步驟，直接用 base stage。
#
# FROM public.ecr.aws/amazonlinux/amazonlinux:2 AS kmstool-builder
# RUN yum install -y \
#         git cmake3 gcc openssl-devel \
#         aws-nitro-enclaves-sdk-c-devel && \
#     git clone https://github.com/aws/aws-nitro-enclaves-sdk-c.git /sdk && \
#     cmake3 -S /sdk -B /sdk/build \
#           -DCMAKE_BUILD_TYPE=Release && \
#     cmake3 --build /sdk/build --target kmstool_enclave_cli

# ── 最終鏡像 ────────────────────────────────────────────────────────────────
FROM base AS final

WORKDIR /app

# （Attestation 模式）從 builder stage 複製工具
# COPY --from=kmstool-builder /sdk/build/kmstool_enclave_cli ./kmstool_enclave_cli

COPY app.py .

# ── 環境變數預設值（可在 nitro-cli run-enclave 時透過 --env 覆寫）───────────
ENV AWS_REGION=us-east-1
ENV USE_ATTESTATION=false
ENV VSOCK_LISTEN_PORT=5000
ENV KMS_PROXY_VSOCK_PORT=8000
ENV BRIDGE_LOCAL_PORT=8001

# Enclave 執行時無 root CA bundle，設為空讓 boto3 使用內建 certifi
ENV AWS_CA_BUNDLE=""

CMD ["python3", "app.py"]
