"""MT4 连接池

管理 MT4 Manager API 连接的生命周期:
- 连接创建/销毁
- 健康检查 (定期 Ping)
- 自动重连
- 最小/最大连接数控制
- Prometheus 监控指标

环境变量:
  MT4_POOL_MIN: 最小连接数 (默认 1)
  MT4_POOL_MAX: 最大连接数 (默认 5)
  MT4_POOL_HEALTH_INTERVAL: 健康检查间隔秒 (默认 30)
  MT4_POOL_ACQUIRE_TIMEOUT: 获取连接超时秒 (默认 10)
  MT4_POOL_MAX_AGE: 连接最大存活秒 (默认 3600)
  MT4_POOL_METRICS_ENABLED: 是否启用 Prometheus (默认 true)
"""
import logging
import os
import threading
import time
from contextlib import contextmanager
from queue import Queue, Empty
from typing import Optional, Generator

from mt4_manager import MT4ManagerConnection
from mt4_types import RET_OK

logger = logging.getLogger(__name__)

# Prometheus (可选)
try:
    from prometheus_client import Counter, Gauge, Histogram, start_http_server
    PROMETHEUS_AVAILABLE = True
except ImportError:
    PROMETHEUS_AVAILABLE = False


# ==================== Metrics Singleton ====================

class _MetricsSingleton:
    _instance = None
    _lock = threading.Lock()

    def __new__(cls):
        if cls._instance is None:
            with cls._lock:
                if cls._instance is None:
                    cls._instance = super().__new__(cls)
                    cls._instance._initialized = False
        return cls._instance

    def init(self):
        if self._initialized or not PROMETHEUS_AVAILABLE:
            return
        labels = ["pool"]
        self.total       = Gauge("mt4_pool_total",     "Total connections",     labels)
        self.available   = Gauge("mt4_pool_available", "Available connections", labels)
        self.created     = Counter("mt4_pool_created_total",  "Connections created", labels)
        self.closed      = Counter("mt4_pool_closed_total",   "Connections closed",  labels)
        self.acquire     = Counter("mt4_pool_acquire_total",  "Acquire attempts",    labels)
        self.timeout     = Counter("mt4_pool_timeout_total",  "Acquire timeouts",    labels)
        self.health_fail = Counter("mt4_pool_health_fail_total", "Health failures",  labels)
        self.acquire_dur = Histogram("mt4_pool_acquire_seconds", "Acquire duration", labels,
                           buckets=(0.001, 0.01, 0.05, 0.1, 0.5, 1, 2.5, 5, 10))
        self._initialized = True


_metrics = _MetricsSingleton()


class PoolMetrics:
    def __init__(self, name: str = "default"):
        self.name = name
        self.enabled = (
            PROMETHEUS_AVAILABLE
            and os.environ.get("MT4_POOL_METRICS_ENABLED", "true").lower() in ("true", "1", "yes")
        )
        if self.enabled:
            _metrics.init()

    def _lbl(self):
        return {"pool": self.name}

    def update(self, total: int, avail: int):
        if not self.enabled: return
        _metrics.total.labels(**self._lbl()).set(total)
        _metrics.available.labels(**self._lbl()).set(avail)

    def inc_created(self):
        if self.enabled: _metrics.created.labels(**self._lbl()).inc()

    def inc_closed(self):
        if self.enabled: _metrics.closed.labels(**self._lbl()).inc()

    def inc_acquire(self):
        if self.enabled: _metrics.acquire.labels(**self._lbl()).inc()

    def inc_timeout(self):
        if self.enabled: _metrics.timeout.labels(**self._lbl()).inc()

    def inc_health_fail(self):
        if self.enabled: _metrics.health_fail.labels(**self._lbl()).inc()

    def observe_acquire(self, dur: float):
        if self.enabled: _metrics.acquire_dur.labels(**self._lbl()).observe(dur)


# ==================== 连接封装 ====================

class ConnectionWrapper:
    """连接封装, 记录创建时间和空闲时间"""

    def __init__(self, conn: MT4ManagerConnection, pool_name: str = "default"):
        self.conn = conn
        self.pool_name = pool_name
        self.created_at = time.time()
        self.last_used = time.time()
        self._healthy = True

    def update_used(self):
        self.last_used = time.time()

    @property
    def age(self) -> float:
        return time.time() - self.created_at

    @property
    def idle_time(self) -> float:
        return time.time() - self.last_used


# ==================== 连接池 ====================

class MT4ConnectionPool:
    """MT4 Manager API 连接池"""

    def __init__(
        self,
        host: str,
        port: int,
        login: int,
        password: str,
        pool_name: str = "default",
        min_connections: int = 1,
        max_connections: int = 5,
        acquire_timeout: float = 10.0,
        health_interval: float = 30.0,
        max_age: float = 3600.0,
        max_idle: float = 300.0,
        working_dir: str = "",
    ):
        self.host = host
        self.port = port
        self.login = login
        self.password = password
        self.pool_name = pool_name
        self.min_connections = min_connections
        self.max_connections = max_connections
        self.acquire_timeout = acquire_timeout
        self.health_interval = health_interval
        self.max_age = max_age
        self.max_idle = max_idle
        self.working_dir = working_dir

        self._queue: Queue = Queue()
        self._all_connections: list = []
        self._lock = threading.Lock()
        self._metrics = PoolMetrics(pool_name)
        self._closed = False
        self._health_thread: Optional[threading.Thread] = None

    @property
    def server_addr(self) -> str:
        return f"{self.host}:{self.port}"

    def start(self):
        """启动连接池, 预热最小连接数"""
        logger.info("[Pool:%s] Starting (min=%d max=%d) → %s",
                    self.pool_name, self.min_connections, self.max_connections, self.server_addr)
        for _ in range(self.min_connections):
            try:
                wrapper = self._create_connection()
                self._queue.put(wrapper)
            except Exception as e:
                logger.error("[Pool:%s] Pre-warm connection failed: %s", self.pool_name, e)

        self._health_thread = threading.Thread(
            target=self._health_loop, daemon=True, name=f"mt4-pool-health-{self.pool_name}"
        )
        self._health_thread.start()
        logger.info("[Pool:%s] Started with %d connections", self.pool_name, self._queue.qsize())

    def stop(self):
        """关闭全部连接"""
        self._closed = True
        with self._lock:
            for wrapper in self._all_connections:
                try:
                    wrapper.conn.release()
                    self._metrics.inc_closed()
                except Exception as e:
                    logger.warning("[Pool:%s] Close error: %s", self.pool_name, e)
            self._all_connections.clear()
        logger.info("[Pool:%s] Stopped", self.pool_name)

    @contextmanager
    def get_connection(self) -> Generator[ConnectionWrapper, None, None]:
        """使用上下文管理器获取连接, 用完自动归还"""
        if self._closed:
            raise RuntimeError("Pool is closed")

        start = time.time()
        self._metrics.inc_acquire()
        wrapper = None

        try:
            # 先尝试从队列获取
            try:
                wrapper = self._queue.get(timeout=self.acquire_timeout)
            except Empty:
                # 队列空: 尝试新建连接
                with self._lock:
                    if len(self._all_connections) < self.max_connections:
                        wrapper = self._create_connection()
                    else:
                        self._metrics.inc_timeout()
                        raise TimeoutError(
                            f"[Pool:{self.pool_name}] 连接池已满 ({self.max_connections}), 等待超时"
                        )

            # 健康检查
            if not self._check_health(wrapper):
                logger.warning("[Pool:%s] Unhealthy connection, replacing...", self.pool_name)
                self._destroy_connection(wrapper)
                wrapper = self._create_connection()

            wrapper.update_used()
            elapsed = time.time() - start
            self._metrics.observe_acquire(elapsed)
            if elapsed > 2.0:
                logger.warning("[Pool:%s] Slow acquire: %.2fs", self.pool_name, elapsed)

            yield wrapper

        except Exception:
            if wrapper:
                self._destroy_connection(wrapper)
            raise
        else:
            if wrapper and not self._closed:
                self._queue.put(wrapper)

    def _create_connection(self) -> ConnectionWrapper:
        """创建并认证一个新连接"""
        conn = MT4ManagerConnection()
        conn.create()

        if self.working_dir:
            conn.working_directory(self.working_dir)

        logger.debug("[Pool:%s] Connecting to %s", self.pool_name, self.server_addr)
        ret = conn.connect(self.server_addr)
        if ret != RET_OK:
            conn.release()
            raise ConnectionError(
                f"Connect failed: {conn.error_description(ret)} (code={ret})"
            )

        ret = conn.login(self.login, self.password)
        if ret != RET_OK:
            conn.disconnect()
            conn.release()
            raise ConnectionError(
                f"Login failed: {conn.error_description(ret)} (code={ret})"
            )

        wrapper = ConnectionWrapper(conn, self.pool_name)
        with self._lock:
            self._all_connections.append(wrapper)
        self._metrics.inc_created()
        self._update_metrics()
        logger.info("[Pool:%s] New connection created (total=%d)",
                    self.pool_name, len(self._all_connections))
        return wrapper

    def _destroy_connection(self, wrapper: ConnectionWrapper):
        """销毁连接"""
        try:
            wrapper.conn.disconnect()
            wrapper.conn.release()
        except Exception as e:
            logger.warning("[Pool:%s] Destroy error: %s", self.pool_name, e)
        with self._lock:
            if wrapper in self._all_connections:
                self._all_connections.remove(wrapper)
        self._metrics.inc_closed()
        self._update_metrics()

    def _check_health(self, wrapper: ConnectionWrapper) -> bool:
        """检查连接是否健康"""
        # 超龄连接
        if self.max_age > 0 and wrapper.age > self.max_age:
            logger.info("[Pool:%s] Connection expired (age=%.0fs)", self.pool_name, wrapper.age)
            return False
        try:
            ret = wrapper.conn.ping()
            return ret == RET_OK
        except Exception as e:
            logger.warning("[Pool:%s] Ping failed: %s", self.pool_name, e)
            return False

    def _health_loop(self):
        """后台健康检查线程"""
        while not self._closed:
            time.sleep(self.health_interval)
            if self._closed:
                break
            to_replace = []
            # 检查队列中的空闲连接
            checked = []
            while True:
                try:
                    wrapper = self._queue.get_nowait()
                except Empty:
                    break
                if not self._check_health(wrapper):
                    to_replace.append(wrapper)
                    self._metrics.inc_health_fail()
                else:
                    checked.append(wrapper)

            for w in checked:
                self._queue.put(w)

            # 替换不健康连接
            for w in to_replace:
                self._destroy_connection(w)
                try:
                    new_w = self._create_connection()
                    self._queue.put(new_w)
                    logger.info("[Pool:%s] Replaced unhealthy connection", self.pool_name)
                except Exception as e:
                    logger.error("[Pool:%s] Reconnect failed: %s", self.pool_name, e)

            self._update_metrics()

    def _update_metrics(self):
        self._metrics.update(
            total=len(self._all_connections),
            avail=self._queue.qsize(),
        )

    def __repr__(self):
        return (
            f"MT4ConnectionPool(name={self.pool_name!r}, "
            f"total={len(self._all_connections)}, avail={self._queue.qsize()})"
        )


# ==================== 从环境变量创建连接池 ====================

def create_pool_from_env(pool_name: str = "default") -> MT4ConnectionPool:
    """从环境变量读取配置, 创建连接池"""
    server = os.environ.get("MT4_ACCESS_SERVER", "localhost")
    if ":" in server:
        host, port_str = server.rsplit(":", 1)
        port = int(port_str)
    else:
        host = server
        port = int(os.environ.get("MT4_PORT", 443))

    login    = int(os.environ.get("MANAGER_LOGIN", 1))
    password = os.environ.get("MANAGER_PASSWORD", "")

    pool = MT4ConnectionPool(
        host=host,
        port=port,
        login=login,
        password=password,
        pool_name=pool_name,
        min_connections=int(os.environ.get("MT4_POOL_MIN", 1)),
        max_connections=int(os.environ.get("MT4_POOL_MAX", 5)),
        acquire_timeout=float(os.environ.get("MT4_POOL_ACQUIRE_TIMEOUT", 10)),
        health_interval=float(os.environ.get("MT4_POOL_HEALTH_INTERVAL", 30)),
        max_age=float(os.environ.get("MT4_POOL_MAX_AGE", 3600)),
        max_idle=float(os.environ.get("MT4_POOL_MAX_IDLE", 300)),
        working_dir=os.environ.get("MT4_WORKING_DIR", ""),
    )
    return pool


def start_metrics_server(port: int = 9090):
    """启动 Prometheus metrics HTTP 服务"""
    if PROMETHEUS_AVAILABLE:
        try:
            start_http_server(port)
            logger.info("Prometheus metrics server started on port %d", port)
        except Exception as e:
            logger.warning("Failed to start metrics server: %s", e)
