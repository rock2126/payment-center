#!/usr/bin/env python3
"""
Parent 应用程序（宿主机侧）
============================
功能：
  1. 在后台线程中启动 kms_proxy.py（KMS CONNECT 代理）
  2. 通过 KMS GenerateDataKey 生成 AES-256 DEK，加密测试数据
  3. 通过 VSOCK 连接 Enclave，发送加密载荷
  4. 接收解密结果并验证正确性

前提条件：
  - EC2 instance 已开启 Nitro Enclave 功能
  - IAM Role 具有 kms:GenerateDataKey + kms:Decrypt 权限
  - Enclave 已通过 nitro-cli run-enclave 启动（获取 ENCLAVE_CID）

环境变量：
  KMS_KEY_ID    KMS 密钥 ID 或 ARN（必填）
  ENCLAVE_CID   Enclave CID（nitro-cli run-enclave 输出，默认 16）
  AWS_REGION    AWS 区域（默认 us-east-1）

运行：
  KMS_KEY_ID=<key-id> ENCLAVE_CID=16 python3 parent.py
"""

import base64
import json
import logging
import os
import socket
import sys
import threading
import time

import boto3

# ── 日志配置 ────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [PARENT] %(levelname)s %(message)s",
)
log = logging.getLogger(__name__)

# ── 常量 ─────────────────────────────────────────────────────────────────────────────
ENCLAVE_CID   = int(os.getenv("ENCLAVE_CID",  "16"))
ENCLAVE_PORT  = int(os.getenv("ENCLAVE_PORT", "5000"))
AWS_REGION    = os.getenv("AWS_REGION",    "us-east-1")
KMS_KEY_ID    = os.getenv("KMS_KEY_ID",    "")
VSOCK_TIMEOUT = 30                        # 秒


# ═════════════════════════════════════════════════════════════════════════════
# 一、KMS 代理后台线程
# ═════════════════════════════════════════════════════════════════════════════

def _start_kms_proxy() -> None:
    """在后台线程中动态导入并运行 kms_proxy.run()。"""
    import importlib.util, pathlib

    proxy_path = pathlib.Path(__file__).parent / "kms_proxy.py"
    spec = importlib.util.spec_from_file_location("kms_proxy", proxy_path)
    if spec is None or spec.loader is None:
        raise FileNotFoundError(f"找不到 kms_proxy.py: {proxy_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # type: ignore[arg-type]
    module.run()


def start_kms_proxy() -> None:
    t = threading.Thread(target=_start_kms_proxy, daemon=True)
    t.start()
    time.sleep(0.8)    # 等待 VSOCK 服务器就绪
    log.info("kms_proxy 已在后台启动")


# ═════════════════════════════════════════════════════════════════════════════
# 二、数据加密（生成 DEK + AES-GCM）
# ═════════════════════════════════════════════════════════════════════════════

def encrypt_payload(plaintext: bytes) -> dict:
    """
    ⚠️ 安全边界说明（2026-07-26 补）：本函数运行在**宿主机**上，不在 Enclave 内。
       执行期间宿主机内存里同时存在：
         · plaintext（要保护的机密本身）
         · KMS 返回的 DEK 明文（`del` 只是删引用，Python 不保证立即擦除/回收）
       所以「明文从不离开 Enclave」这个说法只适用于解密路径，不适用于这里。
       生产用法应当是：机密在 Enclave 内生成，加密后才交给宿主机保存；
       宿主机永远不接触明文。详见 README「已知局限：写路径在宿主机暴露明文」。

    1. 调用 KMS GenerateDataKey → 获取 DEK 明文（临时使用）+ DEK 密文（传给 Enclave）
    2. 使用 DEK 明文执行 AES-256-GCM 加密
    3. 立即销毁 DEK 明文的引用
    4. 返回 {encrypted_dek, ciphertext, encryption_context, kms_key_id}
    """
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    kms = boto3.client("kms", region_name=AWS_REGION)

    log.info("调用 KMS GenerateDataKey (KeyId=%s)...", KMS_KEY_ID)
    resp = kms.generate_data_key(
        KeyId=KMS_KEY_ID,
        KeySpec="AES_256",
        EncryptionContext={"purpose": "nitro-demo"},
    )
    dek_plaintext  = resp["Plaintext"]       # bytes (32)
    dek_ciphertext = resp["CiphertextBlob"]  # KMS 加密后的 DEK，只有 Enclave + KMS 能解密

    # AES-256-GCM：nonce(12) || ciphertext+tag
    nonce     = os.urandom(12)
    ciphertext = nonce + AESGCM(dek_plaintext).encrypt(nonce, plaintext, None)

    del dek_plaintext   # 尽早清除明文 DEK

    return {
        "encrypted_dek":      base64.b64encode(dek_ciphertext).decode(),
        "ciphertext":         base64.b64encode(ciphertext).decode(),
        "encryption_context": {"purpose": "nitro-demo"},
        "kms_key_id":         KMS_KEY_ID,
    }


# ═════════════════════════════════════════════════════════════════════════════
# 三、VSOCK 通信
# ═════════════════════════════════════════════════════════════════════════════

def call_enclave(action: str, payload: dict | None = None) -> dict:
    """
    通过 VSOCK 向 Enclave 发送 JSON 请求，等待并解析 JSON 响应。
    协议：单行 JSON（以 \\n 结尾）请求/响应。
    """
    request = json.dumps(
        {"action": action, **(payload or {})}, ensure_ascii=False
    ) + "\n"

    sock = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    sock.settimeout(VSOCK_TIMEOUT)
    try:
        sock.connect((ENCLAVE_CID, ENCLAVE_PORT))
        sock.sendall(request.encode())

        buf = b""
        while True:
            chunk = sock.recv(4096)
            if not chunk:
                break
            buf += chunk
            if b"\n" in buf:
                break
    except socket.timeout:
        raise TimeoutError(f"等待 Enclave 响应超时（{VSOCK_TIMEOUT}s）")
    finally:
        sock.close()

    return json.loads(buf.strip())


# ═════════════════════════════════════════════════════════════════════════════
# 四、主流程
# ═════════════════════════════════════════════════════════════════════════════

def main() -> None:
    if not KMS_KEY_ID:
        log.error("请设置环境变量 KMS_KEY_ID（KMS 密钥 ID 或 ARN）")
        sys.exit(1)

    log.info("=" * 60)
    log.info("Parent 应用程序启动")
    log.info("  ENCLAVE_CID  : %d", ENCLAVE_CID)
    log.info("  AWS_REGION   : %s", AWS_REGION)
    log.info("  KMS_KEY_ID   : %s", KMS_KEY_ID)
    log.info("=" * 60)

    # 1. 启动 KMS Proxy ──────────────────────────────────────────────────────
    start_kms_proxy()

    # 2. 健康检查 ──────────────────────────────────────────────────────────────────────────
    log.info("执行健康检查...")
    health = call_enclave("health")
    log.info("Enclave 状态: %s", health)
    if health.get("status") != "ok":
        log.error("Enclave 返回异常状态，终止运行。")
        sys.exit(1)

    # 3. 准备敏感数据并加密 ───────────────────────────────────────────────
    # 实际场景中，此处可替换为私钥、Token、数据库密码等敏感信息
    # 注意：下面这串是 demo 占位字符串，不是任何真实密钥（0xDEADBEEFCAFEBABE 是
    # 经典的填充值）。别把真实私钥填在这里 —— 本函数跑在宿主机上，见
    # encrypt_payload() 顶部的安全边界说明。
    secret = b"Private Key: 0xDEADBEEFCAFEBABE1234567890ABCDEF"
    log.info("原始数据 : %s", secret.decode())

    log.info("加密数据中（KMS GenerateDataKey + AES-256-GCM）...")    
    encrypted = encrypt_payload(secret)
    log.info("encrypted_dek : %s ...", encrypted["encrypted_dek"][:48])
    log.info("ciphertext    : %s ...", encrypted["ciphertext"][:48])

    # 4. 发送给 Enclave 解密 ──────────────────────────────────────────────────
    log.info("向 Enclave (CID %d) 发送加密载荷...", ENCLAVE_CID)
    result = call_enclave("decrypt", encrypted)

    if "error" in result:
        log.error("Enclave 解密失败: %s", result["error"])
        sys.exit(1)

    # 5. 验证结果 ─────────────────────────────────────────────────────────────
    decrypted = base64.b64decode(result["plaintext"])
    log.info("解密结果 : %s", decrypted.decode())

    if decrypted != secret:
        log.error("验证失败：解密结果与原始数据不一致！")
        log.error("  期望: %r", secret)
        log.error("  实际: %r", decrypted)
        sys.exit(1)

    # ── 2026-07-26：修正误导性结论 ────────────────────────────────────────────
    # 原来这里打印的是「数据在 Enclave 外始终处于加密状态 / 明文仅在 Enclave 内可见，
    # 不会泄露给宿主机」。对**读（解密）**路径来说是对的，但对**写（加密）**路径
    # 完全不成立：encrypt_payload() 就跑在宿主机上，
    #   · secret 明文（上面 main() 里那个字符串）在宿主机内存里；
    #   · KMS GenerateDataKey 返回的 DEK 明文也在宿主机内存里。
    # 宿主机被拿下时这两样都能被读到。真正修好需要把「生成/导入机密」整体搬进
    # Enclave（机密在 Enclave 内产生，明文永不出 Enclave），那是一次架构改动，
    # 不在本次加固范围内。详见 README「已知局限：写路径在宿主机暴露明文」。
    log.info("=" * 60)
    log.info("✓ 解密路径验证成功")
    log.info("  * 解密：DEK 只有 Enclave 能向 KMS 解开，明文只在 Enclave 内出现")
    log.info("  * 加密：⚠️ 本脚本在宿主机上加密 —— secret 明文与 DEK 明文都")
    log.info("            短暂存在于宿主机内存，宿主机被入侵即可读取。")
    log.info("            生产环境请让机密在 Enclave 内生成，勿走本路径。")
    log.info("=" * 60)


if __name__ == "__main__":
    main()
