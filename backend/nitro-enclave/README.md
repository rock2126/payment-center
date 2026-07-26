# AWS Nitro Enclaves + KMS — 完整部署指南

## 目录结构

```
nitro-enclave/
├── enclave/
│   ├── app.py            ← Enclave 主程序（VSOCK 服务器 + KMS 解密）
│   ├── requirements.txt  ← Python 依赖列表
│   └── Dockerfile        ← 构建 EIF 镜像用的 Dockerfile
└── parent/
    ├── kms_proxy.py      ← KMS HTTP CONNECT 代理（宿主机侧）
    ├── parent.py         ← Parent 应用程序（数据加密 + 调用 Enclave）
    └── setup.sh          ← 宿主机环境一键初始化脚本
```

---

## 整体架构

```
Parent EC2 实例
┌──────────────────────────────────────────────────────────────┐
│                                                              │
│  parent.py ──VSOCK CID 16:5000──► Enclave (EIF)             │
│                                    ┌────────────────────┐   │
│  kms_proxy.py                      │  app.py            │   │
│  ↑ VSOCK CID ANY:8000              │  ├ VSOCK 服务器     │   │
│  │                                 │  └ KMS 解密逻辑     │   │
│  │◄──VSOCK CID 3:8000─────────────── TCP 桥接:8001      │   │
│  │                                 └────────────────────┘   │
│  │                                                           │
│  └──TCP──► kms.us-east-1.amazonaws.com:443 (HTTPS)         │
│                                                              │
└──────────────────────────────────────────────────────────────┘

数据流（解密流程）：
  Parent                 Enclave                KMS
  ──────────────────────────────────────────────────────
  encrypted_dek ──────► KMS.Decrypt 请求 ──► 校验 PCR0
  ciphertext            ◄─ DEK 明文 ──────   ✓ 返回 DEK
                        AES-GCM 解密
                        明文 ◄──────────── 仅在 Enclave 内可见
```

---

## 快速开始

### 前提条件

- EC2 实例类型：c5n / m5 / r5 等（启动时需勾选 **Nitro Enclave: 启用**）
- IAM Role 所需权限：`kms:GenerateDataKey`、`kms:Decrypt`
- 内存要求：实例总内存 > 8 GB（其中 4 GB 分配给 Enclave）

---

## ⚠️ 安全须读（2026-07-26 加固后补）

### 1. Attestation 现在是默认开启的

`enclave/Dockerfile` 与 `enclave/app.py` 的 `USE_ATTESTATION` 默认值已从 `false`
改成 `true`（fail closed），并且 `kmstool-builder` 阶段和
`COPY --from=kmstool-builder … kmstool_enclave_cli` 已取消注释 —— 在此之前
attestation 这条路径**根本跑不起来**（镜像里没有那个二进制），等于只有 IAM 模式可用。

`app.py` 启动时会检查 `/app/kmstool_enclave_cli` 是否存在，缺失就直接退出，
不会静默降级。

### Attestation 上线清单（只有能登控制台的人能做）

镜像改动本身**还不足以**让 attestation 生效。必须补上这两步，否则纯 IAM 的
`kms:Decrypt` 依然被 KMS 接受，宿主机被入侵即可解密：

1. **记录 PCR0**。构建 EIF 时输出的 `Measurements.PCR0`：

   ```bash
   cd enclave && docker build -t my-enclave-app .
   nitro-cli build-enclave --docker-uri my-enclave-app:latest --output-file my-app.eif
   ```

   > PCR0 会随镜像内容变化。`kmstool-builder` 里的 `git clone` 目前没固定 tag，
   > 每次构建都可能拉到不同的 HEAD → PCR0 变化 → policy 失配。见 Dockerfile 里的 TODO。

2. **把 PCR0 条件写进 KMS key policy**，让不带 attestation 的调用被拒：

   ```json
   {
     "Sid": "AllowOnlyAttestedEnclaveToDecrypt",
     "Effect": "Allow",
     "Principal": { "AWS": "arn:aws:iam::<account-id>:role/<parent-instance-role>" },
     "Action": "kms:Decrypt",
     "Resource": "*",
     "Condition": {
       "StringEqualsIgnoreCase": {
         "kms:RecipientAttestation:ImageSha384": "<PCR0>"
       }
     }
   }
   ```

   同时**移除/收紧**该 role 上任何不带此 Condition 的 `kms:Decrypt` 授权 ——
   否则 IAM-only 路径仍然通，加固白做。

### 2. 已知局限：写路径在宿主机暴露明文

`parent/parent.py` 的 `encrypt_payload()` 跑在**宿主机**上。执行期间宿主机内存里
同时存在：

- 要保护的机密明文本身；
- KMS `GenerateDataKey` 返回的 **DEK 明文**（代码里的 `del` 只删引用，
  Python 不保证立即擦除或回收）。

因此：

| 路径 | 明文是否只在 Enclave 内 |
|------|------------------------|
| 解密（读） | ✅ 是。DEK 只有 Enclave 能向 KMS 解开 |
| 加密（写） | ❌ **否**。机密明文 + DEK 明文都经过宿主机内存 |

`parent.py` 原先在跑完时打印「数据在 Enclave 外始终处于加密状态 / 明文仅在
Enclave 内可见，不会泄露给宿主机」—— 对写路径是错的，已改成准确表述。

**生产用法**：机密应当在 Enclave 内生成（或在 Enclave 内导入），加密后才交给宿主机
保存，宿主机永远不接触明文。把 `encrypt_payload` 搬进 Enclave 是一次架构改动，
尚未实施 —— 在那之前，**不要用这条写路径处理真实私钥**。

`parent.py` 里的 `secret = b"Private Key: 0xDEADBEEF…"` 是 demo 占位串，不是真实密钥。

---

### 步骤一：初始化宿主机环境

```bash
chmod +x parent/setup.sh
./parent/setup.sh

# 重新登录以使 ne/docker 用户组权限生效
exit
```

### 步骤二：构建 EIF 并获取 PCR0

```bash
cd enclave
docker build -t my-enclave-app .

nitro-cli build-enclave \
  --docker-uri my-enclave-app:latest \
  --output-file my-app.eif
```

输出示例，**复制 PCR0 值**：
```json
{
  "Measurements": {
    "PCR0": "a1b2c3d4e5f6...（96 个十六进制字符）",
    "PCR1": "...",
    "PCR2": "..."
  }
}
```

> **PCR0** = Enclave 镜像的 SHA-384 指纹，代表该代码的唯一身份标识。
> 每次 `docker build` 后 PCR0 都会更新，需同步更新 KMS Policy。

### 步骤三：配置 KMS Key Policy

前往 AWS KMS 控制台 → 选择密钥 → **Key Policy** → **Edit**，
在相应的 Statement 中添加以下 Condition（替换原有的 Decrypt 权限）：

```json
{
  "Sid": "AllowNitroEnclaveDecrypt",
  "Effect": "Allow",
  "Principal": {
    "AWS": "arn:aws:iam::<账号ID>:role/<EC2实例的IAM角色名>"
  },
  "Action": "kms:Decrypt",
  "Resource": "*",
  "Condition": {
    "StringEquals": {
      "kms:RecipientAttestation:ImageSha384": "<步骤二获取的 PCR0 值>"
    }
  }
}
```

> **安全说明**：
> - `kms:RecipientAttestation:ImageSha384` 对应 Enclave 的 PCR0
> - KMS 会校验请求中附带的 Attestation Document，确认代码未被篡改
> - 即使宿主机遭到入侵，攻击者也无法直接调用 KMS（因为无法伪造 PCR0）
> - 此保护仅在 **Attestation 模式**（`USE_ATTESTATION=true`）下生效

同时，保留一条**不含 PCR 条件**的 GenerateDataKey 权限（供 Parent 使用）：

```json
{
  "Sid": "AllowParentGenerateDataKey",
  "Effect": "Allow",
  "Principal": {
    "AWS": "arn:aws:iam::<账号ID>:role/<EC2实例的IAM角色名>"
  },
  "Action": "kms:GenerateDataKey",
  "Resource": "*"
}
```

### 步骤四：启动 Enclave

```bash
nitro-cli run-enclave \
  --eif my-app.eif \
  --memory 4096 \
  --cpu-count 2 \
  --enclave-cid 16

# 查看 Enclave 运行状态
nitro-cli describe-enclaves

# 查看 Enclave 日志（调试用）
nitro-cli console --enclave-id <enclave-id>
```

### 步骤五：运行 Parent 应用程序

```bash
cd ..   # 返回 nitro-enclave/ 目录

export KMS_KEY_ID="alias/my-nitro-key"   # 或完整 ARN
export AWS_REGION="us-east-1"
export ENCLAVE_CID=16                    # 与 --enclave-cid 一致

pip3 install boto3 cryptography
python3 parent/parent.py
```

预期输出：
```
[PARENT] 原始数据 : Private Key: 0xDEADBEEFCAFEBABE...
[PARENT] 加密数据中（KMS GenerateDataKey + AES-256-GCM）...
[PARENT] 向 Enclave (CID 16) 发送加密载荷...
[PARENT] 解密结果 : Private Key: 0xDEADBEEFCAFEBABE...
[PARENT] ✓ 全流程验证成功！
[PARENT]   * 数据在 Enclave 外始终处于加密状态
[PARENT]   * 明文仅在 Enclave 内可见，不会泄露给宿主机
```

---

## 两种 KMS 解密模式

| 模式 | `USE_ATTESTATION` | 安全等级 | 适用场景 |
|------|-------------------|----------|----------|
| **IAM 模式** | `false`（默认） | 中（依赖 IAM Role） | 开发/测试 |
| **Attestation 模式** | `true` | 高（PCR0 硬件验证） | 生产环境 |

切换到 Attestation 模式：

1. 取消 `Dockerfile` 中 `kmstool_enclave_cli` 相关的注释
2. 重新执行 `docker build` 并 `build-enclave`
3. 更新 KMS Policy 中的 PCR0 值
4. 启动 Enclave 时添加：`--env USE_ATTESTATION=true`

```bash
nitro-cli run-enclave \
  --eif my-app.eif \
  --memory 4096 \
  --cpu-count 2 \
  --enclave-cid 16 \
  --env USE_ATTESTATION=true \
  --env AWS_REGION=us-east-1
```

---

## 消息协议

Parent ↔ Enclave 之间通过 VSOCK 传输**单行 JSON**（以 `\n` 结尾）。

### 健康检查

```json
// 请求
{"action": "health"}

// 响应
{"status": "ok", "enclave": "running", "region": "us-east-1", "attestation_mode": false}
```

### 解密

```json
// 请求
{
  "action": "decrypt",
  "encrypted_dek": "<base64 编码的 KMS 加密 DEK>",
  "ciphertext":    "<base64 编码的 AES-GCM 密文（nonce[12] || ct+tag）>",
  "encryption_context": {"purpose": "nitro-demo"},
  "kms_key_id": "alias/my-key"
}

// 成功响应
{"status": "ok", "plaintext": "<base64 编码的明文>"}

// 失败响应
{"error": "错误描述"}
```

---

## 常见问题

### `nitro-cli: command not found`

重新登录以应用 `ne` 用户组权限，或使用 `sudo` 前缀。

### `VSOCK connect refused`

确认 Enclave 已启动（`nitro-cli describe-enclaves`），且 `--enclave-cid` 与代码中的配置一致。

### KMS `AccessDeniedException`

- 确认 IAM Role 已绑定正确的 Policy
- Attestation 模式下请确认 PCR0 值与 Key Policy 中的值一致（重新构建镜像后 PCR0 会变化）
- 确认 EC2 实例的 Metadata Service（IMDSv2）未被禁用

### Enclave 启动失败 `insufficient memory`

减少 `--memory` 分配值或升级实例型号，并同步调整 `allocator.yaml` 中的 `memory_mib`。

### `docker: Cannot connect to the Docker daemon`

重新登录以使 `docker` 用户组权限生效，或使用 `sudo` 前缀。
