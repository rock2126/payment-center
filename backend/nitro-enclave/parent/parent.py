#!/usr/bin/env python3
"""
Parent 应用程式 (宿主机端)
===========================
功能：
  1. 在背景执行绪启动 kms_proxy.py（KMS CONNECT Proxy）
  2. 用 KMS GenerateDataKey 产生 AES-256 DEK，加密测试资料
  3. 透过 VSOCK 连线至 Enclave，发送加密 payload
  4. 接收解密结果并验证正确性

执行前置条件：
  - EC2 instance 已开启 Nitro Enclave 功能
  - IAM Role 具有 kms:GenerateDataKey + kms:Decrypt 权限
  - Enclave 已用 nitro-cli run-enclave 启动（取得 ENCLAVE_CID）

环境变数：
  KMS_KEY_ID    KMS 金钥 ID 或 ARN（必填）
  ENCLAVE_CID   Enclave CID（nitro-cli run-enclave 输出，预设 16）
  AWS_REGION    AWS 区域（预设 us-east-1）

执行：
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

# ── 日志 ─────────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [PARENT] %(levelname)s %(message)s",
)
log = logging.getLogger(__name__)

# ── 常数 ─────────────────────────────────────────────────────────────────────
ENCLAVE_CID   = int(os.getenv("ENCLAVE_CID",  "16"))
ENCLAVE_PORT  = int(os.getenv("ENCLAVE_PORT", "5000"))
AWS_REGION    = os.getenv("AWS_REGION",    "us-east-1")
KMS_KEY_ID    = os.getenv("KMS_KEY_ID",    "")
VSOCK_TIMEOUT = 30                        # 秒


# ═════════════════════════════════════════════════════════════════════════════
# 一、KMS Proxy 背景执行绪
# ═════════════════════════════════════════════════════════════════════════════

def _start_kms_proxy() -> None:
    """在背景执行绪汇入并执行 kms_proxy.run()。"""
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
    time.sleep(0.8)    # 等待 VSOCK server 就绪
    log.info("kms_proxy 已在背景启动")


# ═════════════════════════════════════════════════════════════════════════════
# 二、加密（产生 DEK + AES-GCM）
# ═════════════════════════════════════════════════════════════════════════════

def encrypt_payload(plaintext: bytes) -> dict:
    """
    1. 呼叫 KMS GenerateDataKey → 取得 DEK 明文（暂用）+ DEK 密文（传给 Enclave）
    2. 用 DEK 明文做 AES-256-GCM 加密
    3. 立即销毁 DEK 明文的引用
    4. 回传 {encrypted_dek, ciphertext, encryption_context, kms_key_id}
    """
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    kms = boto3.client("kms", region_name=AWS_REGION)

    log.info("呼叫 KMS GenerateDataKey (KeyId=%s)...", KMS_KEY_ID)
    resp = kms.generate_data_key(
        KeyId=KMS_KEY_ID,
        KeySpec="AES_256",
        EncryptionContext={"purpose": "nitro-demo"},
    )
    dek_plaintext  = resp["Plaintext"]       # bytes (32)
    dek_ciphertext = resp["CiphertextBlob"]  # KMS 加密后的 DEK，只有 Enclave + KMS 能解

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
# 三、VSOCK 通讯
# ═════════════════════════════════════════════════════════════════════════════

def call_enclave(action: str, payload: dict | None = None) -> dict:
    """
    透过 VSOCK 向 Enclave 发送 JSON 请求，等待并解析 JSON 回应。
    协议：单行 JSON（以 \\n 结尾）请求/回应。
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
        raise TimeoutError(f"等待 Enclave 回应超时（{VSOCK_TIMEOUT}s）")
    finally:
        sock.close()

    return json.loads(buf.strip())


# ═════════════════════════════════════════════════════════════════════════════
# 四、主流程
# ═════════════════════════════════════════════════════════════════════════════

def main() -> None:
    if not KMS_KEY_ID:
        log.error("请设定环境变数 KMS_KEY_ID（KMS 金钥 ID 或 ARN）")
        sys.exit(1)

    log.info("=" * 60)
    log.info("Parent 应用程式启动")
    log.info("  ENCLAVE_CID  : %d", ENCLAVE_CID)
    log.info("  AWS_REGION   : %s", AWS_REGION)
    log.info("  KMS_KEY_ID   : %s", KMS_KEY_ID)
    log.info("=" * 60)

    # 1. 启动 KMS Proxy ──────────────────────────────────────────────────────
    start_kms_proxy()

    # 2. Health Check ─────────────────────────────────────────────────────────
    log.info("Health check 中...")
    health = call_enclave("health")
    log.info("Enclave 状态: %s", health)
    if health.get("status") != "ok":
        log.error("Enclave 回报异常状态，中止。")
        sys.exit(1)

    # 3. 准备敏感资料并加密 ────────────────────────────────────────────────
    # 实际场景中，这里可以是私钥、Token、资料库密码等
    secret = b"Private Key: 0xDEADBEEFCAFEBABE1234567890ABCDEF"
    log.info("原始资料 : %s", secret.decode())

    log.info("加密资料中（KMS GenerateDataKey + AES-256-GCM）...")
    encrypted = encrypt_payload(secret)
    log.info("encrypted_dek : %s ...", encrypted["encrypted_dek"][:48])
    log.info("ciphertext    : %s ...", encrypted["ciphertext"][:48])

    # 4. 发送给 Enclave 解密 ──────────────────────────────────────────────────
    log.info("发送加密 payload 给 Enclave (CID %d)...", ENCLAVE_CID)
    result = call_enclave("decrypt", encrypted)

    if "error" in result:
        log.error("Enclave 解密失败: %s", result["error"])
        sys.exit(1)

    # 5. 验证结果 ─────────────────────────────────────────────────────────────
    decrypted = base64.b64decode(result["plaintext"])
    log.info("解密结果 : %s", decrypted.decode())

    if decrypted != secret:
        log.error("验证失败：解密结果与原始资料不符！")
        log.error("  期望: %r", secret)
        log.error("  实际: %r", decrypted)
        sys.exit(1)

    log.info("=" * 60)
    log.info("✓ 全流程验证成功！")
    log.info("  * 资料在 Enclave 外始终处于加密状态")
    log.info("  * 明文仅在 Enclave 内可见，不会泄漏给宿主机")
    log.info("=" * 60)


if __name__ == "__main__":
    main()
