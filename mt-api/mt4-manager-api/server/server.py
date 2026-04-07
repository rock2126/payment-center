"""MT4 Manager API gRPC 服务端入口"""
import logging
import os
import signal
import sys

# ===== 配置日志 =====
logging.basicConfig(
    stream=sys.stdout,
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)

import grpc
from concurrent import futures

from grpc_health.v1 import health_pb2, health_pb2_grpc
from grpc_health.v1.health import HealthServicer
from grpc_reflection.v1alpha import reflection

import pb2 as pb_pkg  # generated pb2 stubs package

from pb2 import (
    trade_pb2_grpc,
    query_pb2_grpc,
    admin_pb2_grpc,
    dealer_pb2_grpc,
)
from connection_pool import create_pool_from_env
from pumping import PumpingManager
from auth import AuthInterceptor
from services import TradeService, QueryService, AdminService, DealerService
from lark_notify import init_notifier, LarkLogHandler, LarkNotifier

# ===== 配置 =====
HOST = "0.0.0.0"
PORT = int(os.environ.get("GRPC_PORT", 9001))

# 服务模式: all | trade | query | admin | dealer
SERVICE_MODE = os.environ.get("MT4_SERVICE_MODE", "all").lower()

# Pumping 实时推送
PUMPING_ENABLED = os.environ.get("MT4_PUMPING_ENABLED", "false").lower() in ("true", "1", "yes")

# gRPC workers
GRPC_WORKERS = int(os.environ.get("GRPC_WORKERS", 10))

# HTTP REST API (FastAPI)
HTTP_ENABLED = os.environ.get("HTTP_ENABLED", "true").lower() in ("true", "1", "yes")

# 全局句柄（用于优雅关闭）
_grpc_server = None
_pool = None
_pumping: PumpingManager = None
_dealer_svc: DealerService = None
_notifier: LarkNotifier = None


def _shutdown_handler(signum, frame):
    logger.info("Received signal %s, shutting down...", signum)

    if _notifier and _notifier.enabled:
        _notifier.service_stop("收到信号 %s" % signum)

    if _grpc_server:
        _grpc_server.stop(grace=10)

    if _dealer_svc:
        try:
            _dealer_svc.close()
        except Exception as e:
            logger.warning("dealer_svc.close: %s", e)

    if _pumping:
        try:
            _pumping.stop()
        except Exception as e:
            logger.warning("pumping.stop: %s", e)

    if _pool:
        try:
            _pool.stop()
        except Exception as e:
            logger.warning("pool.stop: %s", e)

    logger.info("Shutdown complete.")
    sys.exit(0)


def _register_services(server, pool, pumping):
    """根据 SERVICE_MODE 注册 gRPC 服务"""
    global _dealer_svc
    registered = []

    mode = SERVICE_MODE

    if mode in ("all", "trade"):
        svc = TradeService(pool)
        trade_pb2_grpc.add_TradeServiceServicer_to_server(svc, server)
        registered.append("TradeService")

    if mode in ("all", "query"):
        svc = QueryService(pool, pumping)
        query_pb2_grpc.add_QueryServiceServicer_to_server(svc, server)
        registered.append("QueryService")

    if mode in ("all", "admin"):
        svc = AdminService(pool)
        admin_pb2_grpc.add_AdminServiceServicer_to_server(svc, server)
        registered.append("AdminService")

    if mode in ("all", "dealer"):
        _dealer_svc = DealerService(pool, pumping)
        dealer_pb2_grpc.add_DealerServiceServicer_to_server(_dealer_svc, server)
        registered.append("DealerService")

    logger.info("Registered services: %s", registered)
    return registered


def _setup_reflection(server, service_names):
    """启用 gRPC Server Reflection（方便调试）"""
    all_names = list(service_names) + [reflection.SERVICE_NAME]
    reflection.enable_server_reflection(all_names, server)


def _setup_health(server) -> HealthServicer:
    """健康检查"""
    health_servicer = HealthServicer()
    health_pb2_grpc.add_HealthServicer_to_server(health_servicer, server)
    health_servicer.set("", health_pb2.HealthCheckResponse.SERVING)
    return health_servicer


def main():
    global _grpc_server, _pool, _pumping, _notifier

    signal.signal(signal.SIGINT, _shutdown_handler)
    signal.signal(signal.SIGTERM, _shutdown_handler)

    # ---- Lark 告警 ----
    _notifier = init_notifier()
    if _notifier.enabled:
        logging.getLogger().addHandler(LarkLogHandler(_notifier))

    logger.info("Starting MT4 Manager API server (mode=%s)...", SERVICE_MODE)

    # ---- 连接池 ----
    _pool = create_pool_from_env()
    _pool.start()
    logger.info("Connection pool started: min=%d max=%d", _pool._min_size, _pool._max_size)

    # ---- Pumping (实时事件) ----
    if PUMPING_ENABLED:
        try:
            _pumping = PumpingManager(_pool)
            _pumping.start()
            logger.info("Pumping manager started")
        except Exception as e:
            logger.error("Failed to start pumping manager: %s", e)
            _pumping = None
    else:
        logger.info("Pumping disabled (MT4_PUMPING_ENABLED=false)")

    # ---- 认证拦截器 ----
    auth_interceptor = AuthInterceptor.from_env()

    # ---- gRPC 服务端 ----
    _grpc_server = grpc.server(
        futures.ThreadPoolExecutor(max_workers=GRPC_WORKERS),
        interceptors=[auth_interceptor],
        options=[
            ("grpc.max_send_message_length", 64 * 1024 * 1024),    # 64 MB
            ("grpc.max_receive_message_length", 64 * 1024 * 1024),
            ("grpc.keepalive_time_ms", 30_000),
            ("grpc.keepalive_timeout_ms", 5_000),
            ("grpc.keepalive_permit_without_calls", 1),
        ],
    )

    registered_svcs = _register_services(_grpc_server, _pool, _pumping)

    # 收集服务全名用于 reflection
    service_names = []
    for svc_name in registered_svcs:
        module_map = {
            "TradeService": "trade_pb2",
            "QueryService": "query_pb2",
            "AdminService": "admin_pb2",
            "DealerService": "dealer_pb2",
        }
        try:
            mod = getattr(pb_pkg, module_map[svc_name], None)
            if mod:
                descriptor = getattr(mod, "DESCRIPTOR", None)
                if descriptor:
                    for name in descriptor.services_by_name:
                        service_names.append(
                            f"{descriptor.package}.{name}"
                        )
        except Exception:
            pass

    _setup_health(_grpc_server)
    _setup_reflection(_grpc_server, service_names)

    # ---- 监听端口 ----
    listen_addr = f"{HOST}:{PORT}"

    # TLS 支持
    tls_cert = os.environ.get("TLS_CERT_FILE")
    tls_key = os.environ.get("TLS_KEY_FILE")
    if tls_cert and tls_key:
        with open(tls_cert, "rb") as f:
            cert_chain = f.read()
        with open(tls_key, "rb") as f:
            private_key = f.read()
        credentials = grpc.ssl_server_credentials([(private_key, cert_chain)])
        _grpc_server.add_secure_port(listen_addr, credentials)
        logger.info("TLS enabled, listening on %s", listen_addr)
    else:
        _grpc_server.add_insecure_port(listen_addr)
        logger.info("Listening on %s (plaintext)", listen_addr)

    _grpc_server.start()
    logger.info("MT4 Manager API gRPC server started")

    if _notifier and _notifier.enabled:
        _notifier.service_start()

    # ---- HTTP REST API (FastAPI + uvicorn, daemon 线程) ----
    if HTTP_ENABLED:
        try:
            from http_server import start_http_server
            start_http_server(_pool, _pumping)
        except Exception as e:
            logger.error("Failed to start HTTP server: %s", e)

    _grpc_server.wait_for_termination()


if __name__ == "__main__":
    main()
