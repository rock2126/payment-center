import os
import logging
import signal
import sys

# ===== 第一步：立即配置日志系统 =====
# 必须在导入任何使用 logger 的模块之前完成
from telemetry import TraceLogFilter

# 创建自定义 handler 并配置 filter
trace_filter = TraceLogFilter()
handler = logging.StreamHandler(sys.stdout)
handler.setLevel(logging.INFO)
handler.addFilter(trace_filter)
formatter = logging.Formatter(
    "%(asctime)s [%(levelname)s] [trace_id=%(trace_id)s span_id=%(span_id)s] %(name)s: %(message)s"
)
handler.setFormatter(formatter)

# 配置 root logger
root_logger = logging.getLogger()
root_logger.setLevel(logging.INFO)
root_logger.addHandler(handler)

logger = logging.getLogger(__name__)
logger.info("Logging system initialized with TraceLogFilter")

# ===== 第二步：导入其他模块 =====
import grpc
from concurrent import futures
from pb2 import mt5_service_pb2_grpc as rpc
import pb2 as pb
from grpc_reflection.v1alpha import reflection
from grpc_health.v1 import health_pb2_grpc, health_pb2
from grpc_health.v1.health import HealthServicer

# 分离服务模块
from connection_pool import create_pool_from_env, start_metrics_server
from services import (
    TradeService, QueryService, AdminService,
    AsyncTradeService, NotificationService, QuotesService,
    MonitoringService, ConfigService, ReportsService
)
from cache import RedisCache
from pumping import PumpingManager
from websocket_manager import WebSocketManager, WEBSOCKETS_AVAILABLE
from mq_manager import MQManager, create_mq_manager_from_env

# OpenTelemetry, Auth, Lark 通知
from telemetry import init_telemetry, configure_trace_logging, TelemetryManager
from auth import AuthInterceptor
from lark_notify import init_notifier, LarkLogHandler, LarkNotifier

HOST = "0.0.0.0"
PORT = int(os.environ.get("GRPC_PORT", 9001))


# 从环境变量拿 access server, 支持 host:port 格式
_mt5_server = os.environ.get("MT5_ACCESS_SERVER", "localhost")
if ":" in _mt5_server:
    MANAGER_HOST, _port_str = _mt5_server.rsplit(":", 1)
    MANAGER_PORT = int(_port_str)
else:
    MANAGER_HOST = _mt5_server
    MANAGER_PORT = int(os.environ.get("MT5_PORT", 443))
MANAGER_LOGIN = int(os.environ.get("MANAGER_LOGIN", 1000))
MANAGER_PASS = os.environ.get("MANAGER_PASSWORD", "4%XS8kl=75ZhQ")

# Admin API 账户（用于品种管理等，需要 Admin 权限）
# 如果未设置，默认使用 Manager 账户（但这可能权限不足）
ADMIN_LOGIN = int(os.environ.get("ADMIN_LOGIN", os.environ.get("MANAGER_LOGIN", 1000)))
ADMIN_PASS = os.environ.get("ADMIN_PASSWORD", os.environ.get("MANAGER_PASSWORD", "4%XS8kl=75ZhQ"))

# 服务模式: all / trade / query / admin / async / notification / quotes / monitoring / config / reports
SERVICE_MODE = os.environ.get("MT5_SERVICE_MODE", "all")

# 全局变量用于优雅关闭
_services = []  # 分离服务列表
_grpc_server = None
_manager_pool = None
_redis_cache = None  # Redis cache for query caching
_pumping_manager = None  # Pumping manager for real-time events
_websocket_manager = None  # WebSocket push manager
_mq_manager = None  # Message queue push manager
_telemetry: TelemetryManager = None
_notifier: LarkNotifier = None


def _shutdown_handler(signum, frame):
    """信号处理器：优雅关闭服务"""
    logger.info("Received signal %s, shutting down gracefully...", signum)
    
    # 发送 Lark 通知
    if _notifier:
        _notifier.service_stop(f"Signal {signum}")
    
    if _grpc_server:
        # 停止接受新请求，等待现有请求完成
        _grpc_server.stop(grace=10)  # 10秒优雅关闭
    
    # 关闭服务
    for svc in _services:
        try:
            svc.shutdown()
        except Exception as e:
            logger.warning("Failed to shutdown service: %s", e)
    
    # 关闭 Pumping Manager
    if _pumping_manager:
        try:
            _pumping_manager.stop()
        except Exception as e:
            logger.warning("Failed to stop pumping manager: %s", e)
    
    # 关闭 WebSocket 推送
    if _websocket_manager:
        try:
            _websocket_manager.stop()
        except Exception as e:
            logger.warning("Failed to stop WebSocket manager: %s", e)
    
    # 关闭 MQ 推送
    if _mq_manager:
        try:
            _mq_manager.close()
        except Exception as e:
            logger.warning("Failed to close MQ manager: %s", e)
    
    # 关闭连接池
    if _manager_pool:
        _manager_pool.shutdown()
    
    # 关闭 Redis cache
    if _redis_cache:
        _redis_cache.close()
    
    # 关闭 OpenTelemetry
    if _telemetry:
        _telemetry.shutdown()
    
    logger.info("Shutdown complete")
    sys.exit(0)


def serve():
    global _grpc_server, _services, _manager_pool, _redis_cache, _pumping_manager, _telemetry, _notifier, _websocket_manager, _mq_manager
    
    # ========== 初始化基础设施 ==========
    
    # 0. 先配置日志（避免后续日志输出时缺少 trace_id 字段）
    from telemetry import configure_trace_logging
    configure_trace_logging()
    
    # 1. 初始化 OpenTelemetry
    _telemetry = init_telemetry()
    if _telemetry.enabled:
        _telemetry.instrument_grpc_server()
    
    # 2. 初始化 Lark 通知
    _notifier = init_notifier()
    
    # 3. 初始化 Redis Cache (可通过 REDIS_CACHE_ENABLED 控制)
    _redis_cache = RedisCache.from_env()
    
    # 4. 初始化 Pumping Manager (可通过 MT5_PUMPING_ENABLED 控制)
    # notification 和 quotes 服务需要 PumpingManager 做实时事件推送
    # cache-api / common-api 等查询服务不需要 pumping，使用连接池直连
    # 当 MT5_PUMPING_ENABLED 未设置且 SERVICE_MODE=all 时，自动启用 pumping
    pumping_env = os.environ.get("MT5_PUMPING_ENABLED", "").lower()
    pumping_enabled = pumping_env in ("true", "1", "yes")
    pumping_explicitly_disabled = pumping_env in ("false", "0", "no")
    if not pumping_enabled and not pumping_explicitly_disabled and SERVICE_MODE in ("all",):
        pumping_enabled = True
        logger.info("Auto-enabling PumpingManager for SERVICE_MODE=%s", SERVICE_MODE)
    
    if pumping_enabled:
        try:
            _pumping_manager = PumpingManager.from_env()
            _pumping_manager.start()
            logger.info("PumpingManager started for real-time event streaming")
        except Exception as e:
            logger.error("Failed to start PumpingManager: %s", e)
            _pumping_manager = None
    
    # 5. 初始化 WebSocket 推送管理器 (可通过 WEBSOCKET_ENABLED 控制)
    _websocket_manager = None
    websocket_enabled = os.environ.get("WEBSOCKET_ENABLED", "false").lower() in ("true", "1", "yes")
    if websocket_enabled and WEBSOCKETS_AVAILABLE:
        try:
            ws_host = os.environ.get("WEBSOCKET_HOST", "0.0.0.0")
            ws_port = int(os.environ.get("WEBSOCKET_PORT", "8765"))
            ws_auth_token = os.environ.get("WEBSOCKET_AUTH_TOKEN", "")
            _websocket_manager = WebSocketManager(host=ws_host, port=ws_port, auth_token=ws_auth_token)
            _websocket_manager.start()
            logger.info("WebSocket server started on ws://%s:%d (auth=%s)", ws_host, ws_port, "enabled" if ws_auth_token else "disabled")

            # 桥接 PumpingManager 事件 → WS 广播
            if _pumping_manager:
                _websocket_manager.start_pump_bridge(_pumping_manager)
        except Exception as e:
            logger.error("Failed to start WebSocket server: %s", e)
            _websocket_manager = None
    elif websocket_enabled and not WEBSOCKETS_AVAILABLE:
        logger.warning("WebSocket enabled but websockets library not installed")
    
    # 6. 初始化 MQ 推送管理器 (可通过 MQ_TYPE 控制)
    _mq_manager = create_mq_manager_from_env()
    
    # 7. 添加 Lark 日志处理器 (ERROR 级别以上发送到 Lark)
    if _notifier and _notifier.enabled:
        lark_handler = LarkLogHandler(_notifier)
        logging.getLogger().addHandler(lark_handler)
    
    # ========== 服务配置 ==========
    
    # 🔴 重要：gRPC 流式连接每个占用 1 个 worker 线程
    # 如果有大量流式订阅（Subscribe*），需要足够多的 worker
    # 每个 worker 约占用 1-2MB 内存，500 worker ≈ 500MB-1GB
    max_workers = int(os.environ.get("GRPC_MAX_WORKERS", 100))
    pump_mode = os.environ.get("MT5_PUMPING_MODE", "orders")
    use_pool = os.environ.get("USE_CONNECTION_POOL", "true").lower() in ("true", "1", "yes")
    
    # 连接池配置
    pool_min = os.environ.get("MT5_POOL_MIN_CONNECTIONS", "5")
    pool_max = os.environ.get("MT5_POOL_MAX_CONNECTIONS", "20")
    
    # 认证配置
    auth_enabled = os.environ.get("AUTH_ENABLED", "false").lower() in ("true", "1", "yes")
    
    logger.info("=" * 60)
    logger.info("MT5 Manager gRPC Server Starting")
    logger.info("=" * 60)
    logger.info("Configuration:")
    logger.info("  - MT5 Server: %s:%s", MANAGER_HOST, MANAGER_PORT)
    logger.info("  - Manager Login: %s", MANAGER_LOGIN)
    logger.info("  - gRPC Port: %s", PORT)
    logger.info("  - Max Workers: %s", max_workers)
    logger.info("  - Pump Mode: %s", pump_mode)
    logger.info("  - Connection Pool: %s (min=%s, max=%s)", use_pool, pool_min, pool_max)
    logger.info("  - Service Mode: %s", SERVICE_MODE)
    logger.info("  - OpenTelemetry: %s", "enabled" if _telemetry.enabled else "disabled")
    logger.info("  - Auth: %s", "enabled" if auth_enabled else "disabled")
    logger.info("  - Lark Notify: %s", "enabled" if _notifier and _notifier.enabled else "disabled")
    logger.info("  - Redis Cache: %s", "enabled" if _redis_cache and _redis_cache.enabled else "disabled")
    logger.info("  - Pumping (Real-time): %s", "enabled" if _pumping_manager else "disabled")
    logger.info("  - WebSocket Push: %s", "enabled" if _websocket_manager else "disabled")
    logger.info("  - MQ Push: %s", _mq_manager.mq_type.value if _mq_manager else "disabled")
    logger.info("=" * 60)
    
    # 注册信号处理器
    signal.signal(signal.SIGTERM, _shutdown_handler)
    signal.signal(signal.SIGINT, _shutdown_handler)
    
    # ========== 创建 gRPC Server ==========
    
    # 5. 创建认证拦截器
    interceptors = []
    if auth_enabled:
        auth_interceptor = AuthInterceptor.from_env()
        interceptors.append(auth_interceptor)
    
    # gRPC Server Options - 解决 too_many_pings 问题
    # 参考: https://grpc.github.io/grpc/python/grpc.html#server-side-configuration
    # 参考: https://grpc.io/docs/guides/keepalive/
    grpc_options = [
        # Keepalive 服务端参数 - 控制服务端发送 ping 的行为
        ('grpc.keepalive_time_ms', 60000),              # 60秒：服务端空闲60s后发送ping
        ('grpc.keepalive_timeout_ms', 20000),           # 20秒：ping超时时间
        ('grpc.http2.max_pings_without_data', 0),       # 0=无限制（允许无数据时发送ping）
        
        # Keepalive Enforcement Policy - 控制客户端 ping 频率
        ('grpc.keepalive_permit_without_calls', 1),     # 1=允许无活动流时客户端发送ping
        ('grpc.http2.min_time_between_pings_ms', 30000), # 30秒：客户端ping最小间隔（放宽限制）
        ('grpc.http2.min_ping_interval_without_data_ms', 30000), # 30秒：无数据时最小ping间隔
        
        # 连接管理
        ('grpc.max_connection_idle_ms', 300000),        # 5分钟：空闲连接超时
        ('grpc.max_connection_age_ms', 28800000),       # 8小时：连接最大存活时间（streaming 连接需要长时间保持）
        ('grpc.max_connection_age_grace_ms', 30000),    # 30秒：关闭前的grace period（给streaming足够时间完成）
        
        # 消息大小限制
        ('grpc.max_send_message_length', 100 * 1024 * 1024),  # 100MB
        ('grpc.max_receive_message_length', 100 * 1024 * 1024),  # 100MB
    ]
    
    _grpc_server = grpc.server(
        futures.ThreadPoolExecutor(max_workers=max_workers),
        interceptors=interceptors,
        options=grpc_options,
    )
    
    # 使用分离的服务架构
    logger.info("Starting in %s mode (Separated Services)", SERVICE_MODE.upper())
    
    # 从环境变量读取 pump_mode（仅用于日志显示，实际 Pumping 由 PumpingManager 处理）
    pump_mode_str = os.environ.get("MT5_PUMPING_MODE", "full")
    # 使用 PumpingManager.PUMP_MODES 保持一致
    pump_mode = PumpingManager.PUMP_MODES.get(pump_mode_str.lower(), PumpingManager.PUMP_MODE_FULL)
    logger.info("Using pump_mode: %s (0x%x)", pump_mode_str, pump_mode)
    
    # 创建连接池 - 注意：连接池不需要 pump 模式，只用于 API 调用
    # pump_mode=0 可以创建更多连接，不受 pump 连接数限制
    _manager_pool = create_pool_from_env(
        host=MANAGER_HOST,
        port=MANAGER_PORT,
        login=MANAGER_LOGIN,
        password=MANAGER_PASS,
        pump_mode=0,  # 连接池不需要 pump，设为 0
        pool_name="manager",
        api_type="manager",
    )
    
    # 初始化服务变量 (用于跨服务引用)
    async_trade_service = None
    notification_service = None
    quotes_service = None
    
    # 创建服务实例
    if SERVICE_MODE in ("all", "trade"):
        trade_service = TradeService(_manager_pool, cache=_redis_cache)
        _services.append(trade_service)
        logger.info("  - TradeService created (%d methods, cache=%s)", 
                    len(TradeService.METHODS),
                    "enabled" if _redis_cache and _redis_cache.enabled else "disabled")
    
    if SERVICE_MODE in ("all", "query"):
        query_service = QueryService(
            _manager_pool,
            cache=_redis_cache,
            pumping_manager=_pumping_manager,
        )
        _services.append(query_service)
        logger.info("  - QueryService created (%d methods, cache=%s)", 
                    len(QueryService.METHODS), 
                    "enabled" if _redis_cache and _redis_cache.enabled else "disabled")
    
    if SERVICE_MODE in ("all", "admin"):
        # AdminAPI 单例模式（MT5 限制 Admin 账号只能有一个并发连接）
        admin_service = AdminService(
            pool=_manager_pool,
            admin_host=MANAGER_HOST,
            admin_port=MANAGER_PORT,
            admin_login=ADMIN_LOGIN,
            admin_password=ADMIN_PASS,
            cache=_redis_cache,
        )
        _services.append(admin_service)
        logger.info("  - AdminService created (%d methods, cache=%s)", 
                    len(AdminService.METHODS), "enabled" if _redis_cache and _redis_cache.enabled else "disabled")
        
        # 注意: 已移除启动时的 Symbols 缓存预热，避免 AdminAPI 连接阻塞导致 probe 超时
        # 首次请求时会自动从 MT5 加载并缓存（通过 QueryService.GetAllSymbols）
    
    if SERVICE_MODE in ("all", "async"):
        async_trade_service = AsyncTradeService(_manager_pool, cache=_redis_cache)
        _services.append(async_trade_service)
        logger.info("  - AsyncTradeService created (%d methods)", len(AsyncTradeService.METHODS))
    
    if SERVICE_MODE in ("all", "notification"):
        notification_service = NotificationService(
            _manager_pool,
            pumping_manager=_pumping_manager,
            websocket_manager=_websocket_manager,
            mq_manager=_mq_manager,
        )
        _services.append(notification_service)
        logger.info("  - NotificationService created (%d methods, pumping=%s, websocket=%s, mq=%s)", 
                    len(NotificationService.METHODS),
                    "enabled" if _pumping_manager else "disabled",
                    "enabled" if _websocket_manager else "disabled",
                    _mq_manager.mq_type.value if _mq_manager else "disabled")
    
    if SERVICE_MODE in ("all", "quotes"):
        quotes_service = QuotesService(
            _manager_pool,
            pumping_manager=_pumping_manager,
            redis_cache=_redis_cache,
        )
        _services.append(quotes_service)
        logger.info("  - QuotesService created (%d methods, pumping=%s, redis=%s)", 
                    len(QuotesService.METHODS),
                    "enabled" if _pumping_manager else "disabled",
                    "enabled" if _redis_cache and _redis_cache.enabled else "disabled")
    
    if SERVICE_MODE in ("all", "monitoring"):
        # 需要在其他服务之后创建，以便引用它们
        monitoring_service = MonitoringService(
            _manager_pool,
            pumping_manager=_pumping_manager,
            notification_service=notification_service if SERVICE_MODE == "all" else None,
            quotes_service=quotes_service if SERVICE_MODE == "all" else None,
            async_trade_service=async_trade_service if SERVICE_MODE == "all" else None,
        )
        _services.append(monitoring_service)
        logger.info("  - MonitoringService created (%d methods)", len(MonitoringService.METHODS))
    
    if SERVICE_MODE in ("all", "config"):
        config_service = ConfigService(_manager_pool)
        _services.append(config_service)
        logger.info("  - ConfigService created (%d methods)", len(ConfigService.METHODS))
    
    if SERVICE_MODE in ("all", "reports"):
        reports_service = ReportsService(_manager_pool)
        _services.append(reports_service)
        logger.info("  - ReportsService created (%d methods)", len(ReportsService.METHODS))
    
    # 方法子集过滤: 通过 MT5_METHODS_SUBSET 环境变量限制服务只暴露指定方法
    # 用于 cache-api vs common-api、notification-order vs notification-config 等场景
    # 格式: 逗号分隔的方法名列表, 如 "GetUser,GetAccount,GetPositions"
    methods_subset_str = os.environ.get("MT5_METHODS_SUBSET", "").strip()
    if methods_subset_str:
        allowed_methods = set(m.strip() for m in methods_subset_str.split(",") if m.strip())
        for svc in _services:
            original_count = len(svc.METHODS)
            svc.METHODS = [m for m in svc.METHODS if m in allowed_methods]
            if len(svc.METHODS) < original_count:
                logger.info("  - %s methods filtered: %d -> %d (subset: %s)", 
                           svc.__class__.__name__, original_count, len(svc.METHODS),
                           ",".join(svc.METHODS))
    
    # 注册服务到 gRPC server
    # gRPC 只能注册一个 Servicer 实现，所以需要组合服务
    if SERVICE_MODE == "all":
        combined_service = _create_combined_service(_services)
        rpc.add_MT5ManagerServicer_to_server(combined_service, _grpc_server)
        logger.info("  - CombinedService registered with %d total methods", 
                    sum(len(s.METHODS) for s in _services))
    elif len(_services) == 1:
        # 单个服务模式: 如果配置了方法子集, 使用 guarded wrapper 拒绝非白名单方法
        svc = _services[0]
        if methods_subset_str:
            guarded = _create_method_guarded_service(svc)
            rpc.add_MT5ManagerServicer_to_server(guarded, _grpc_server)
            logger.info("  - %s registered (guarded, %d methods)", 
                       svc.__class__.__name__, len(svc.METHODS))
        else:
            rpc.add_MT5ManagerServicer_to_server(svc, _grpc_server)
            logger.info("  - %s registered", svc.__class__.__name__)
    
    # 健康检查服务
    health = HealthServicer()
    health.set('', health_pb2.HealthCheckResponse.SERVING)
    health_pb2_grpc.add_HealthServicer_to_server(health, _grpc_server)

    # 启动 Prometheus 指标服务
    metrics_port = int(os.environ.get("PROMETHEUS_METRICS_PORT", 9090))
    if os.environ.get("PROMETHEUS_METRICS_ENABLED", "true").lower() in ("true", "1", "yes"):
        start_metrics_server(metrics_port)
        logger.info("Prometheus metrics available at http://0.0.0.0:%d/metrics", metrics_port)

    SERVICE_NAMES = (
        pb.DESCRIPTOR.services_by_name['MT5Manager'].full_name,
        reflection.SERVICE_NAME
    )
    reflection.enable_server_reflection(SERVICE_NAMES, _grpc_server)
    _grpc_server.add_insecure_port(f"{HOST}:{PORT}")
    logger.info("MT5 Manager gRPC server listening on %s:%s", HOST, PORT)
    _grpc_server.start()
    
    # 发送启动通知
    if _notifier and _notifier.enabled:
        _notifier.service_start()
    
    try:
        _grpc_server.wait_for_termination()
    except KeyboardInterrupt:
        logger.info("Interrupted, shutting down...")
        _shutdown_handler(signal.SIGINT, None)


def _create_method_guarded_service(service):
    """创建方法守卫服务，只暴露 service.METHODS 中列出的方法
    
    gRPC servicer 注册后，所有类方法都可被调用。
    此 wrapper 确保非白名单方法返回 UNIMPLEMENTED，实现方法级隔离。
    用于 cache-api vs common-api、notification-order vs notification-config 等场景。
    """
    allowed = set(service.METHODS)
    
    class MethodGuardedService(rpc.MT5ManagerServicer):
        def __init__(self, inner):
            self._inner = inner
            self._allowed = allowed
            # 只暴露白名单方法
            for method_name in self._allowed:
                if hasattr(inner, method_name):
                    setattr(self, method_name, getattr(inner, method_name))
            logger.info("MethodGuardedService: %d methods allowed, %d blocked", 
                       len(self._allowed),
                       len([m for m in dir(inner) if not m.startswith('_') and callable(getattr(inner, m, None))]) - len(self._allowed))
        
        def shutdown(self):
            if hasattr(self._inner, 'shutdown'):
                self._inner.shutdown()
    
    return MethodGuardedService(service)


def _create_combined_service(services):
    """创建组合服务，将多个服务的方法合并到一个 Servicer"""
    class CombinedMT5Service(rpc.MT5ManagerServicer):
        """组合服务：代理到分离的服务"""
        
        def __init__(self, services):
            self._services = services
            self._method_map = {}
            
            # 构建方法映射
            for svc in services:
                for method in svc.METHODS:
                    if hasattr(svc, method):
                        self._method_map[method] = getattr(svc, method)
                        # 同时设置到自身
                        setattr(self, method, getattr(svc, method))
            
            logger.info("CombinedMT5Service created with %d methods", len(self._method_map))
        
        def shutdown(self):
            for svc in self._services:
                try:
                    svc.shutdown()
                except Exception as e:
                    logger.warning("Failed to shutdown service: %s", e)
    
    return CombinedMT5Service(services)


if __name__ == "__main__":
    serve()