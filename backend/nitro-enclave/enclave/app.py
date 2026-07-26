#!/usr/bin/env python3
"""
Nitro Enclave 主程序
====================
职责：
  1. 通过 VSOCK 端口 5000 接受来自 Parent 实例的连接
  2. 启动本地 TCP<-->VSOCK 桥接，使 boto3 能通过 CONNECT 代理调用 KMS
  3. 支持两种 KMS 解密模式：
       IAM 模式（USE_ATTESTATION=false）：通过 CONNECT 代理直接使用 boto3（测试用）
       Attestation 模式（USE_ATTESTATION=true）：调用 kmstool_enclave_cli（生产用）
  4. 使用 KMS 解密的 DEK 对 AES-GCM 密文进行解密，返回明文；明文严禁离开 Enclave

架构：
  Parent ──VSOCK:5000──► Enclave(app.py)
                              │
                              ▼
                    本地 TCP 127.0.0.1:BRIDGE_PORT
                              │  (boto3 CONNECT 代理)
                              ▼
               TCP<-->VSOCK 桥接线程
                              │
                    VSOCK CID 3:KMS_PROXY_VSOCK_PORT
                              │
                              ▼
                    Parent(kms_proxy.py) ──HTTPS──► AWS KMS
"""

import base64
import json
import logging
import os
import socket
import threading
import time

# ── 日志配置 ────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [ENCLAVE] %(levelname)s %(message)s",
)
log = logging.getLogger(__name__)

# ── 常量（可通过环境变量覆盖） ───────────────────────────────────────────────
PARENT_CID            = 3                                     # Parent 实例固定 CID
VSOCK_LISTEN_PORT     = int(os.getenv("VSOCK_LISTEN_PORT", "5000"))
KMS_PROXY_VSOCK_PORT  = int(os.getenv("KMS_PROXY_VSOCK_PORT", "8000"))   # kms_proxy.py 监听的 VSOCK 端口
BRIDGE_LOCAL_PORT     = int(os.getenv("BRIDGE_LOCAL_PORT",   "8001"))    # 本地桥接 TCP 端口
AWS_REGION            = os.getenv("AWS_REGION", "us-east-1")
# 2026-07-26：默认从 "false" 改为 "true"（fail closed）。
# 以前不传环境变量就静默走纯 IAM 的 kms:Decrypt，宿主机被拿下即可解密，
# enclave 的隔离等于没有意义。现在默认要求 attestation；
# 要退回 IAM 模式必须显式 USE_ATTESTATION=false。
USE_ATTESTATION       = os.getenv("USE_ATTESTATION", "true").lower() == "true"


# ═════════════════════════════════════════════════════════════════════════════
# 一、TCP <--> VSOCK 桥接（使 boto3/urllib3 能通过 HTTP CONNECT 代理访问 KMS）
# ═════════════════════════════════════════════════════════════════════════════

def _relay(src: socket.socket, dst: socket.socket) -> None:
    """全双工数据转发：src → dst，任意一端关闭则同时关闭两端。"""
    try:
        while True:
            chunk = src.recv(65536)
            if not chunk:
                break
            dst.sendall(chunk)
    except OSError:
        pass
    finally:
        for s in (src, dst):
            try:
                s.close()
            except OSError:
                pass


def _handle_bridge_conn(tcp_sock: socket.socket) -> None:
    """每个 TCP 连接对应一个 VSOCK 连接，执行双向数据中继。"""
    vsock = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    try:
        vsock.settimeout(10)
        vsock.connect((PARENT_CID, KMS_PROXY_VSOCK_PORT))
        vsock.settimeout(None)
    except OSError as exc:
        log.error("桥接——无法连接至 VSOCK CID %d 端口 %d: %s",
                  PARENT_CID, KMS_PROXY_VSOCK_PORT, exc)
        tcp_sock.close()
        return

    threading.Thread(target=_relay, args=(tcp_sock, vsock), daemon=True).start()
    threading.Thread(target=_relay, args=(vsock, tcp_sock), daemon=True).start()


def start_bridge() -> None:
    """
    在 127.0.0.1:BRIDGE_LOCAL_PORT 启动本地 TCP 服务器。
    每个接入的 TCP 连接都会被转发至 VSOCK CID 3:KMS_PROXY_VSOCK_PORT。
    boto3 通过 HTTP CONNECT 代理配置（proxies={"https": "http://127.0.0.1:BRIDGE_LOCAL_PORT"}）
    使用此桥接调用 KMS。
    """
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", BRIDGE_LOCAL_PORT))
    srv.listen(32)
    log.info("TCP<→>VSOCK 桥接已启动：127.0.0.1:%d → VSOCK CID %d:%d",
             BRIDGE_LOCAL_PORT, PARENT_CID, KMS_PROXY_VSOCK_PORT)

    def _loop() -> None:
        while True:
            try:
                conn, _ = srv.accept()
                threading.Thread(
                    target=_handle_bridge_conn, args=(conn,), daemon=True
                ).start()
            except OSError as exc:
                # EINTR（信号中断）等瞬时错误直接重试；
                # 若 socket 已不可用则记录并退出，外部不再重启（Enclave 会随之崩溃）
                import errno as _errno
                if exc.errno == _errno.EINTR:
                    continue
                log.error("桥接 Accept 异常（不可恢复）: %s", exc)
                break

    threading.Thread(target=_loop, daemon=True).start()


# ═════════════════════════════════════════════════════════════════════════════
# 二、KMS 解密
# ═════════════════════════════════════════════════════════════════════════════

def _create_kms_client():
    """
    创建 boto3 KMS 客户端，强制通过本地桥接（HTTP CONNECT 代理）访问 KMS。
    boto3 → CONNECT 127.0.0.1:BRIDGE_LOCAL_PORT → VSOCK → Parent → KMS HTTPS
    TLS 由 boto3 与 KMS 端点直接建立（CONNECT 隧道透明转发），凭据验证正常。
    """
    import boto3
    import botocore.config

    proxy_url = f"http://127.0.0.1:{BRIDGE_LOCAL_PORT}"
    return boto3.client(
        "kms",
        region_name=AWS_REGION,
        config=botocore.config.Config(
            proxies={"https": proxy_url},
            connect_timeout=10,
            read_timeout=30,
            retries={"max_attempts": 3},
        ),
    )


def kms_decrypt_iam(encrypted_dek: bytes, enc_ctx: dict) -> bytes:
    """
    IAM 模式（USE_ATTESTATION=false）：
    直接调用 KMS Decrypt，EC2 实例角色需拥有 kms:Decrypt 权限。
    KMS Policy 条件通常为 VPC 端点或 IP 白名单，不含 PCR 验证。
    适合开发测试，无法抵御宿主机遭入侵的场景。
    """
    client = _create_kms_client()
    resp = client.decrypt(
        CiphertextBlob=encrypted_dek,
        EncryptionContext=enc_ctx,
    )
    return resp["Plaintext"]  # type: ignore[return-value]


def kms_decrypt_attestation(encrypted_dek_b64: str, kms_key_id: str, enc_ctx: dict) -> bytes:
    """
    Attestation 模式（USE_ATTESTATION=true）：
    使用 AWS 提供的 kmstool_enclave_cli 二进制文件调用 KMS。
    流程：
      1. 工具调用 /dev/nsm 获取 Attestation Document（含临时 RSA 公钥）
      2. 将 Document 附加到 KMS Decrypt 请求的 Recipient 字段
      3. KMS 校验 PCR0（kms:RecipientAttestation:ImageSha384 条件）
      4. KMS 使用 Attestation Document 中的 RSA 公钥加密返回的 DEK 明文
      5. 工具内部用私钥解密，返回明文 DEK

    需在 Dockerfile 中 COPY kmstool_enclave_cli /app/
    （从 aws-nitro-enclaves-sdk-c 编译获取）
    """
    import subprocess

    cmd = [
        "/app/kmstool_enclave_cli", "decrypt",
        "--region",                  AWS_REGION,
        "--proxy-port",              str(KMS_PROXY_VSOCK_PORT),
        "--aws-access-key-id",       os.getenv("AWS_ACCESS_KEY_ID",     ""),
        "--aws-secret-access-key",   os.getenv("AWS_SECRET_ACCESS_KEY", ""),
        "--aws-session-token",       os.getenv("AWS_SESSION_TOKEN",     ""),
        "--ciphertext",              encrypted_dek_b64,
    ]
    # 若加密时使用了 EncryptionContext，解密时必须传入相同的值，否则 KMS 会拒绝
    if enc_ctx:
        for k, v in enc_ctx.items():
            cmd += ["--encryption-context", f"{k}={v}"]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    if result.returncode != 0:
        raise RuntimeError(f"kmstool_enclave_cli 执行失败: {result.stderr.strip()}")

    out = json.loads(result.stdout)
    return base64.b64decode(out["Plaintext"])


# ═════════════════════════════════════════════════════════════════════════════
# 三、AES-256-GCM 解密
# ═════════════════════════════════════════════════════════════════════════════

def aes_gcm_decrypt(payload: bytes, key: bytes) -> bytes:
    """
    载荷格式：nonce[12 字节] || ciphertext+tag
    AES-256-GCM，tag 长度 16 字节（由 cryptography 库自动处理）。
    """
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    if len(payload) < 28:  # 12 nonce + 16 tag（最小长度）
        raise ValueError(f"载荷长度不足：{len(payload)} 字节（需 ≥ 28）")

    nonce = payload[:12]
    ct_with_tag = payload[12:]          # AESGCM.decrypt 期望格式为 ct || tag
    return AESGCM(key[:32]).decrypt(nonce, ct_with_tag, None)


# ═════════════════════════════════════════════════════════════════════════════
# 四、请求分发
# ═════════════════════════════════════════════════════════════════════════════

def _handle_decrypt(req: dict) -> dict:
    """
    解密流程：
      Parent 发送 {encrypted_dek, ciphertext, encryption_context, kms_key_id}
        ↓
      Enclave 调用 KMS 解密 encrypted_dek → DEK（AES-256 密钥）
        ↓
      Enclave 使用 DEK 对 ciphertext 执行 AES-256-GCM 解密 → 明文
        ↓
      向 Parent 返回 {status: "ok", plaintext: <base64>}
    """
    encrypted_dek_b64 = req.get("encrypted_dek")
    ciphertext_b64    = req.get("ciphertext")
    enc_ctx           = req.get("encryption_context") or {}
    kms_key_id        = req.get("kms_key_id", "")

    if not encrypted_dek_b64 or not ciphertext_b64:
        return {"error": "缺少必要字段：encrypted_dek 或 ciphertext"}

    try:
        encrypted_dek = base64.b64decode(encrypted_dek_b64)
        ciphertext    = base64.b64decode(ciphertext_b64)
    except Exception as exc:
        return {"error": f"Base64 解码失败: {exc}"}

    # ── KMS 解密 DEK ──────────────────────────────────────────────────────
    try:
        if USE_ATTESTATION:
            dek = kms_decrypt_attestation(encrypted_dek_b64, kms_key_id, enc_ctx)
        else:
            dek = kms_decrypt_iam(encrypted_dek, enc_ctx)
    except Exception as exc:
        log.error("KMS 解密失败: %s", exc)
        return {"error": f"KMS 解密失败: {exc}"}

    # ── AES-GCM 解密 ──────────────────────────────────────────────────────
    try:
        plaintext = aes_gcm_decrypt(ciphertext, dek)
    except Exception as exc:
        log.error("AES-GCM 解密失败: %s", exc)
        return {"error": f"AES-GCM 解密失败: {exc}"}
    finally:
        # 显式删除 DEK 引用，尽早释放（Python 无法保证立即 GC）
        del dek

    return {
        "status":    "ok",
        "plaintext": base64.b64encode(plaintext).decode(),
    }


def handle_request(raw: bytes) -> bytes:
    """解析 JSON 请求，路由到对应处理函数，返回以 \\n 结尾的 JSON 响应。"""
    try:
        req = json.loads(raw.strip())
    except json.JSONDecodeError as exc:
        result: dict = {"error": f"JSON 解析失败: {exc}"}
        return (json.dumps(result, ensure_ascii=False) + "\n").encode()

    action = req.get("action", "")

    if action == "health":
        result = {
            "status":           "ok",
            "enclave":          "running",
            "region":           AWS_REGION,
            "attestation_mode": USE_ATTESTATION,
        }
    elif action == "decrypt":
        result = _handle_decrypt(req)
    else:
        result = {"error": f"未知操作: {action!r}"}

    return (json.dumps(result, ensure_ascii=False) + "\n").encode()


# ═════════════════════════════════════════════════════════════════════════════
# 五、VSOCK 服务器（主循环）
# ═════════════════════════════════════════════════════════════════════════════

def _handle_vsock_conn(conn: socket.socket, cid: int) -> None:
    log.info("← 收到 Parent 连接（CID %d）", cid)
    try:
        buf = b""
        while True:
            chunk = conn.recv(4096)
            if not chunk:
                break
            buf += chunk
            if b"\n" in buf:
                break
        if buf:
            conn.sendall(handle_request(buf))
    except OSError as exc:
        log.error("连接处理异常: %s", exc)
    finally:
        conn.close()


def run_vsock_server() -> None:
    srv = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    srv.bind((socket.VMADDR_CID_ANY, VSOCK_LISTEN_PORT))
    srv.listen(16)
    log.info("VSOCK 服务器正在监听，端口 %d", VSOCK_LISTEN_PORT)

    while True:
        conn, (cid, _) = srv.accept()
        threading.Thread(
            target=_handle_vsock_conn, args=(conn, cid), daemon=True
        ).start()


# ═════════════════════════════════════════════════════════════════════════════
# 入口点
# ═════════════════════════════════════════════════════════════════════════════

if __name__ == "__main__":
    log.info("=" * 60)
    log.info("Nitro Enclave 正在启动")
    log.info("  AWS Region        : %s", AWS_REGION)
    log.info("  Attestation 模式  : %s", USE_ATTESTATION)
    log.info("  VSOCK 监听端口    : %d", VSOCK_LISTEN_PORT)
    log.info("  KMS 代理端口      : %d → VSOCK CID 3:%d",
             BRIDGE_LOCAL_PORT, KMS_PROXY_VSOCK_PORT)
    log.info("=" * 60)

    # 2026-07-26：启动即校验，别等到第一次 decrypt 才发现二进制不在
    if USE_ATTESTATION and not os.path.exists("/app/kmstool_enclave_cli"):
        log.error("USE_ATTESTATION=true 但 /app/kmstool_enclave_cli 不存在。")
        log.error("请用启用了 kmstool-builder 阶段的 enclave/Dockerfile 重新构建 EIF，")
        log.error("或显式设置 USE_ATTESTATION=false 退回 IAM 模式（不推荐，仅测试用）。")
        raise SystemExit(1)

    start_bridge()
    time.sleep(0.3)           # 等待桥接就绪

    run_vsock_server()        # 阻塞于此
