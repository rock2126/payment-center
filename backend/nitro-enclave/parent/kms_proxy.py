#!/usr/bin/env python3
"""
KMS HTTP CONNECT Proxy（宿主机端）
====================================
职责：
  1. 在 VSOCK 上监听来自 Enclave 的连线（Port KMS_PROXY_VSOCK_PORT）
  2. 解析 HTTP CONNECT 请求（格式：CONNECT kms.REGION.amazonaws.com:443 HTTP/1.1）
  3. 建立至 KMS HTTPS 端点的 TCP 连线
  4. 双向转发原始位元组流（透明 TLS tunnel）
     → Enclave 的 boto3 能与 KMS 完成完整 TLS 握手，凭证验证正常
  5. 允许清单限制，仅允许代理至 AWS KMS 端点，防止 SSRF

执行方式：
  python3 kms_proxy.py

架构：
  Enclave(boto3)
      ↓ HTTP CONNECT kms.REGION.amazonaws.com:443
  127.0.0.1:BRIDGE_LOCAL_PORT（Enclave 内的 TCP<-->VSOCK 桥接）
      ↓ VSOCK CID 3 → VSOCK CID <enclave> : KMS_PROXY_VSOCK_PORT
  kms_proxy.py（此档，执行于 Parent EC2）
      ↓ TCP
  kms.REGION.amazonaws.com:443（AWS KMS）
"""

import logging
import os
import re
import socket
import threading

# ── 日志 ─────────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [KMS-PROXY] %(levelname)s %(message)s",
)
log = logging.getLogger(__name__)

# ── 常数 ─────────────────────────────────────────────────────────────────────
VSOCK_LISTEN_PORT   = int(os.getenv("KMS_PROXY_VSOCK_PORT", "8000"))
CONNECT_TIMEOUT_SEC = 10

# 允许代理的 Host 白名单（正则），防止 Enclave 程式码被篡改后用 Proxy 进行 SSRF
# 格式：kms.<region>.amazonaws.com
_ALLOWED_HOST_RE = re.compile(
    r"^kms\.[a-z0-9-]+\.amazonaws\.com$", re.IGNORECASE
)


# ═════════════════════════════════════════════════════════════════════════════
# 工具函式
# ═════════════════════════════════════════════════════════════════════════════

def _relay(src: socket.socket, dst: socket.socket) -> None:
    """双工中继：src → dst，任一方关闭即停止并关闭两端。"""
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


def _send_error(sock: socket.socket, status: int, message: str) -> None:
    try:
        sock.sendall(
            f"HTTP/1.1 {status} {message}\r\n"
            "Content-Length: 0\r\n"
            "\r\n".encode()
        )
    except OSError:
        pass
    finally:
        try:
            sock.close()
        except OSError:
            pass


# ═════════════════════════════════════════════════════════════════════════════
# 核心：处理单一 CONNECT 请求
# ═════════════════════════════════════════════════════════════════════════════

def _handle_connect(sock: socket.socket, client_cid: int) -> None:
    """
    读取 HTTP CONNECT 标头，验证目标 Host，建立上游 TCP 连线，
    回传 200，然后双向透明转发（TLS 位元组流直通至 KMS）。
    """
    # ── 读取请求标头（直到 \\r\\n\\r\\n） ─────────────────────────────────────
    buf = b""
    try:
        while b"\r\n\r\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                sock.close()
                return
            buf += chunk
            if len(buf) > 8192:           # 防止超大标头
                _send_error(sock, 413, "Request Header Too Large")
                return
    except OSError as exc:
        log.error("读取标头失败 (CID %d): %s", client_cid, exc)
        return

    # ── 解析第一行：CONNECT host:port HTTP/1.x ──────────────────────────────
    try:
        first_line = buf.split(b"\r\n")[0].decode("ascii")
        parts      = first_line.split(" ")
        if len(parts) < 2 or parts[0].upper() != "CONNECT":
            _send_error(sock, 405, "Method Not Allowed")
            return

        host, port_str = parts[1].rsplit(":", 1)
        port = int(port_str)
    except (ValueError, UnicodeDecodeError) as exc:
        log.warning("CONNECT 标头解析失败 (CID %d): %s", client_cid, exc)
        _send_error(sock, 400, "Bad Request")
        return

    # ── 白名单验证（仅允许 KMS 端点） ─────────────────────────────────────
    if not _ALLOWED_HOST_RE.match(host):
        log.warning("不允许的目标 (CID %d): %s:%d", client_cid, host, port)
        _send_error(sock, 403, "Forbidden")
        return

    if port != 443:
        log.warning("不允许的埠号 (CID %d): %d", client_cid, port)
        _send_error(sock, 403, "Forbidden")
        return

    log.info("CONNECT %s:%d (CID %d)", host, port, client_cid)

    # ── 建立至 KMS 的 TCP 连线 ─────────────────────────────────────────────
    try:
        upstream = socket.create_connection((host, port), timeout=CONNECT_TIMEOUT_SEC)
        upstream.settimeout(None)
    except OSError as exc:
        log.error("无法连至 %s:%d: %s", host, port, exc)
        _send_error(sock, 503, "Service Unavailable")
        return

    # ── 回传 200，开始透明转发 ────────────────────────────────────────────
    try:
        sock.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
    except OSError as exc:
        log.error("回传 200 失败: %s", exc)
        upstream.close()
        sock.close()
        return

    # 两个方向均在独立执行绪中转发（其中一个结束时会关闭两端 socket）
    threading.Thread(target=_relay, args=(sock, upstream), daemon=True).start()
    threading.Thread(target=_relay, args=(upstream, sock), daemon=True).start()


# ═════════════════════════════════════════════════════════════════════════════
# VSOCK 伺服器
# ═════════════════════════════════════════════════════════════════════════════

def run() -> None:
    """在 VSOCK 上监听，接受来自 Enclave 的连线。"""
    srv = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    # SO_REUSEADDR equivalent for VSOCK（部分 kernel 支援）
    try:
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    except OSError:
        pass
    srv.bind((socket.VMADDR_CID_ANY, VSOCK_LISTEN_PORT))
    srv.listen(32)
    log.info("KMS CONNECT Proxy 已启动，监听 VSOCK Port %d", VSOCK_LISTEN_PORT)
    log.info("允许目标：kms.<region>.amazonaws.com:443")

    while True:
        try:
            conn, (cid, _) = srv.accept()
            threading.Thread(
                target=_handle_connect, args=(conn, cid), daemon=True
            ).start()
        except OSError as exc:
            log.error("Accept 失败: %s", exc)


if __name__ == "__main__":
    run()
