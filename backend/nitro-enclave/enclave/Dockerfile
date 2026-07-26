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

# ── 第二阶段：编译 kmstool_enclave_cli（Attestation 模式所需）────────────────────
# 2026-07-26 安全修复：这一段和下面的 COPY 原本都是注释掉的，导致
# USE_ATTESTATION=true 这条路径在镜像里根本没有可执行文件 —— 也就是说
# 「生产用 attestation」是不可能开起来的，只能退回 IAM 模式。现已启用。
#
# TODO: 把 git clone 固定到审阅过的 tag/commit，避免每次构建拉到不同的 HEAD
#       （HEAD 变了 → PCR0 变了 → KMS key policy 里的 ImageSha384 就失配）。
#       查可用 tag：
#         git ls-remote --tags https://github.com/aws/aws-nitro-enclaves-sdk-c.git
#       然后把 `git clone` 改成 `git clone --depth 1 --branch <tag>`。
FROM public.ecr.aws/amazonlinux/amazonlinux:2 AS kmstool-builder
RUN yum install -y \
        git cmake3 gcc openssl-devel \
        aws-nitro-enclaves-sdk-c-devel && \
    git clone https://github.com/aws/aws-nitro-enclaves-sdk-c.git /sdk && \
    cmake3 -S /sdk -B /sdk/build \
          -DCMAKE_BUILD_TYPE=Release && \
    cmake3 --build /sdk/build --target kmstool_enclave_cli

# ── 最终镜像 ────────────────────────────────────────────────────────────────
FROM base AS final

WORKDIR /app

# （Attestation 模式）从 builder 阶段复制工具二进制文件
COPY --from=kmstool-builder /sdk/build/kmstool_enclave_cli ./kmstool_enclave_cli
RUN chmod 0555 ./kmstool_enclave_cli

COPY app.py .

# ── 环境变量默认值（可在 nitro-cli run-enclave 时通过 --env 覆盖）───────────
ENV AWS_REGION=us-east-1
# 2026-07-26：默认从 false 改为 true（fail closed）。
# false 走的是纯 IAM 的 kms:Decrypt —— 宿主机被拿下就等于能解密，enclave 白做。
# true 走 kmstool_enclave_cli，请求里带 attestation document，KMS 才能用
# kms:RecipientAttestation:ImageSha384 条件校验 PCR0。
# ⚠️ 开启后仍需运维在 KMS key policy 上加那个条件，否则 IAM-only 路径依然被接受
#    —— 见 README「Attestation 上线清单」。
ENV USE_ATTESTATION=true
ENV VSOCK_LISTEN_PORT=5000
ENV KMS_PROXY_VSOCK_PORT=8000
ENV BRIDGE_LOCAL_PORT=8001

# Enclave 运行时无 root CA bundle，设为空以使 boto3 使用内置 certifi
ENV AWS_CA_BUNDLE=""

CMD ["python3", "app.py"]
