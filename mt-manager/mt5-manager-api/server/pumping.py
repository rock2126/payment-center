"""Pumping 模式实时通知服务

MT5 Pumping 模式可以实时接收服务器推送的数据变化：
- 用户变更 (新增、更新、删除)
- 订单变更 (新订单、订单更新、订单删除)
- 持仓变更
- 成交记录
- 报价更新

本模块实现:
1. PumpingEventHandler - 事件处理回调
2. PumpingService - gRPC 流式推送服务
3. 事件订阅管理

使用示例:
    # 启动 Pumping 服务
    pumping = PumpingService(mt5_config)
    pumping.start()
    
    # 订阅事件
    for event in pumping.subscribe(event_types=["order", "position"]):
        print(f"Event: {event}")

环境变量:
    MT5_PUMPING_ENABLED: 是否启用 (default: false)
    MT5_PUMPING_MODE: 模式 (default: orders) - full, users, orders, positions, quotes, trades
                      注意: orders 模式包含订单+持仓推送
    MT5_PUMPING_RECONNECT_INTERVAL: 重连间隔秒数 (default: 5)
    MT5_PUMPING_QUEUE_SIZE: 订阅者队列大小 (default: 1000, 高流量建议 10000+)
"""
import json
import logging
import os
import queue
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field, asdict
from datetime import datetime
from enum import Enum
from typing import Any, Callable, Dict, Iterator, List, Optional, Set

# 从环境变量读取队列大小配置
DEFAULT_QUEUE_SIZE = int(os.getenv("MT5_PUMPING_QUEUE_SIZE", "1000"))

logger = logging.getLogger(__name__)

# 尝试导入 MT5Manager
try:
    import MT5Manager as mt5manager
    MT5_AVAILABLE = True
except ImportError:
    MT5_AVAILABLE = False
    logger.warning("MT5Manager not available")


class EventType(str, Enum):
    """事件类型"""
    # 用户事件
    USER_ADD = "user.add"
    USER_UPDATE = "user.update"
    USER_DELETE = "user.delete"
    
    # 订单事件
    ORDER_ADD = "order.add"
    ORDER_UPDATE = "order.update"
    ORDER_DELETE = "order.delete"
    
    # 持仓事件
    POSITION_ADD = "position.add"
    POSITION_UPDATE = "position.update"
    POSITION_DELETE = "position.delete"
    
    # 成交事件
    DEAL_ADD = "deal.add"
    
    # Margin Call 事件
    MARGIN_CALL = "margin.call"
    STOP_OUT = "margin.stopout"
    
    # 报价事件
    TICK = "tick"
    TICK_STAT = "tick.stat"  # Tick 统计 (高低价等)
    
    # 系统事件
    CONNECTED = "system.connected"
    DISCONNECTED = "system.disconnected"
    ERROR = "system.error"
    HEARTBEAT = "system.heartbeat"
    UNSUBSCRIBED = "system.unsubscribed"  # 订阅者被移除，调用方应退出


@dataclass
class PumpingEvent:
    """Pumping 事件"""
    event_type: str
    timestamp: int  # Unix timestamp ms
    data: Dict[str, Any] = field(default_factory=dict)
    event_id: str = field(default_factory=lambda: str(uuid.uuid4())[:8])
    
    def to_dict(self) -> dict:
        return {
            "event_id": self.event_id,
            "event_type": self.event_type,
            "timestamp": self.timestamp,
            "data": self.data,
        }
    
    def to_json(self) -> str:
        return json.dumps(self.to_dict(), ensure_ascii=False)
    
    @classmethod
    def now(cls, event_type: str, data: dict = None) -> "PumpingEvent":
        return cls(
            event_type=event_type,
            timestamp=int(time.time() * 1000),
            data=data or {},
        )


class RingQueue:
    """高性能环形队列 - 满时自动丢弃最老的事件
    
    优化设计：
    - 生产者路径（put）：利用 deque(maxlen=N).append() 的 GIL 原子性，最小化锁持有时间
    - 仅在有消费者等待时才通知（_waiters 计数器），避免无谓的锁操作
    - 消费者路径（get）：使用 Condition 等待通知，避免 Event 的 Lost Wakeup 问题
    - 统计信息使用原子操作更新
    
    deque(maxlen=N) 特性：
    - append() 在 CPython 中是 GIL 保护的原子操作
    - 满时自动丢弃左端元素（FIFO）
    
    为什么用 Condition 而不是 Event:
    - Event.clear() 和 wait() 之间存在竞态窗口，可能丢失信号（Lost Wakeup）
    - Condition.wait() 会原子地释放锁并等待，被 notify 后重新获取锁
    - 每个 RingQueue 只有一个消费者，用 notify() 而非 notify_all()
    """
    
    def __init__(self, maxsize: int = 1000):
        self._queue = deque(maxlen=maxsize)
        self._maxsize = maxsize
        self._condition = threading.Condition()  # 使用 Condition 避免 Lost Wakeup
        self._waiters = 0  # 等待中的消费者数量（GIL 原子读写）
        
        # 统计信息（允许近似值，不需要精确）
        self._dropped_count = 0
        self._last_get_time = time.time()
        self._last_put_time = time.time()
        self._get_count = 0
    
    def put(self, item):
        """放入事件（高性能路径）
        
        利用 deque(maxlen=N).append() 的原子性，满时自动丢弃最老的事件。
        仅在有消费者在 wait() 中等待时才获取锁并通知，避免无谓的 GIL 争抢。
        """
        # deque(maxlen=N) 满时 append 会自动丢弃左端元素
        # len() 和 append() 之间可能有微小的竞态，但对于统计来说可接受
        if len(self._queue) >= self._maxsize:
            self._dropped_count += 1
        
        self._queue.append(item)  # GIL 保护下是原子的
        self._last_put_time = time.time()
        
        # 仅在有消费者等待时才通知（_waiters 在 GIL 下原子可见）
        if self._waiters > 0:
            with self._condition:
                self._condition.notify()
    
    def put_batch(self, items: List):
        """批量放入事件"""
        if not items:
            return
        
        for item in items:
            if len(self._queue) >= self._maxsize:
                self._dropped_count += 1
            self._queue.append(item)
        
        self._last_put_time = time.time()
        
        # 仅在有消费者等待时才通知
        if self._waiters > 0:
            with self._condition:
                self._condition.notify()
    
    def get(self, timeout: float = None):
        """获取事件，阻塞等待
        
        Args:
            timeout: 超时时间（秒），None 表示永久等待
            
        Returns:
            队列中的事件
            
        Raises:
            queue.Empty: 超时未获取到事件
        """
        # 快速路径：队列非空直接返回
        if self._queue:
            try:
                item = self._queue.popleft()  # GIL 原子
                self._last_get_time = time.time()
                self._get_count += 1
                return item
            except IndexError:
                pass  # 被其他消费者抢走了
        
        # 慢速路径：使用 Condition 等待
        deadline = time.time() + timeout if timeout else None
        
        with self._condition:
            self._waiters += 1
            try:
                while True:
                    # 再次尝试获取（在锁内）
                    if self._queue:
                        try:
                            item = self._queue.popleft()
                            self._last_get_time = time.time()
                            self._get_count += 1
                            return item
                        except IndexError:
                            pass  # 被抢走了，继续等待
                    
                    # 计算剩余等待时间
                    remaining = (deadline - time.time()) if deadline else None
                    if remaining is not None and remaining <= 0:
                        raise queue.Empty()
                    
                    # 原子地释放锁并等待通知
                    notified = self._condition.wait(timeout=remaining)
                    
                    # 超时检查
                    if not notified and deadline and time.time() >= deadline:
                        raise queue.Empty()
            finally:
                self._waiters -= 1
    
    def qsize(self) -> int:
        """当前队列大小（近似值）"""
        return len(self._queue)
    
    def empty(self) -> bool:
        """队列是否为空"""
        return len(self._queue) == 0
    
    def get_nowait(self):
        """非阻塞获取事件
        
        Raises:
            queue.Empty: 队列为空
        """
        try:
            item = self._queue.popleft()
            self._last_get_time = time.time()
            self._get_count += 1
            return item
        except IndexError:
            raise queue.Empty()
    
    @property
    def dropped_count(self) -> int:
        """被丢弃的事件数量（近似值）"""
        return self._dropped_count
    
    @property
    def idle_time(self) -> float:
        """空闲时间（秒）- 最后一次消费到现在"""
        return time.time() - self._last_get_time
    
    def touch(self):
        """更新最后活跃时间，防止被误判为僵尸
        
        当消费者正在等待事件但暂时没有匹配事件时，
        应调用此方法表明消费者仍然活跃。
        """
        self._last_get_time = time.time()
    
    @property
    def get_count(self) -> int:
        """消费次数"""
        return self._get_count


class EventDispatcher:
    """事件分发器
    
    管理订阅者和事件分发，使用环形队列保持最新事件
    """
    
    # 僵尸清理配置
    ZOMBIE_IDLE_THRESHOLD = 120  # 空闲超过120秒判定为僵尸
    ZOMBIE_CLEANUP_INTERVAL = 30  # 每30秒检查一次
    
    def __init__(self, max_queue_size: int = None):
        self._subscribers: Dict[str, RingQueue] = {}
        self._filters: Dict[str, Set[str]] = {}  # subscriber_id -> event_types
        self._lock = threading.Lock()
        self._max_queue_size = max_queue_size or DEFAULT_QUEUE_SIZE
        
        # 僵尸清理线程
        self._cleanup_thread: Optional[threading.Thread] = None
        self._cleanup_stop_event = threading.Event()
        self._start_cleanup_thread()
        
        logger.info("EventDispatcher initialized, max_queue_size=%d (ring buffer), zombie_threshold=%ds", 
                    self._max_queue_size, self.ZOMBIE_IDLE_THRESHOLD)
    
    def _start_cleanup_thread(self):
        """启动僵尸清理线程"""
        self._cleanup_stop_event.clear()
        self._cleanup_thread = threading.Thread(
            target=self._cleanup_zombies_loop,
            name="ZombieCleanup",
            daemon=True
        )
        self._cleanup_thread.start()
        logger.info("Zombie cleanup thread started, interval=%ds", self.ZOMBIE_CLEANUP_INTERVAL)
    
    def _cleanup_zombies_loop(self):
        """僵尸清理循环"""
        while not self._cleanup_stop_event.is_set():
            try:
                self._cleanup_zombies()
            except Exception as e:
                logger.error("Zombie cleanup error: %s", e, exc_info=True)
            
            # 等待下一次清理
            self._cleanup_stop_event.wait(self.ZOMBIE_CLEANUP_INTERVAL)
    
    def _cleanup_zombies(self):
        """清理僵尸订阅者"""
        zombies = []
        
        with self._lock:
            for sub_id, q in list(self._subscribers.items()):
                if q.idle_time > self.ZOMBIE_IDLE_THRESHOLD:
                    zombies.append((sub_id, q.idle_time, q.get_count, q.dropped_count))
        
        if not zombies:
            return
        
        # 清理僵尸（在锁外执行，避免死锁）
        for sub_id, idle_time, get_count, dropped_count in zombies:
            logger.warning("Cleaning zombie subscriber: id=%s idle=%.1fs get_count=%d dropped=%d", 
                          sub_id, idle_time, get_count, dropped_count)
            self.unsubscribe(sub_id)
        
        logger.info("Zombie cleanup completed: removed %d subscribers, remaining=%d", 
                    len(zombies), len(self._subscribers))
    
    def stop(self):
        """停止清理线程"""
        self._cleanup_stop_event.set()
        if self._cleanup_thread and self._cleanup_thread.is_alive():
            self._cleanup_thread.join(timeout=5)
            logger.info("Zombie cleanup thread stopped")

    def subscribe(
        self, 
        event_types: Optional[List[str]] = None,
        subscriber_id: Optional[str] = None,
    ) -> str:
        """订阅事件
        
        Args:
            event_types: 要订阅的事件类型列表，None 表示所有
            subscriber_id: 订阅者 ID，None 自动生成
            
        Returns:
            订阅者 ID
        """
        import traceback
        # 彻底处理换行，确保单行输出 (VictoriaLogs 兼容)
        raw_stack = ''.join(traceback.format_stack()[-4:-1])
        caller_info = ' | '.join(part.strip() for part in raw_stack.replace('\n', ' | ').split(' | ') if part.strip())
        
        with self._lock:
            sub_id = subscriber_id or str(uuid.uuid4())[:8]
            
            # 检查 ID 冲突（理论上极小概率）
            if sub_id in self._subscribers:
                logger.warning("[!] Subscriber ID conflict: %s already exists, generating new ID", sub_id)
                sub_id = str(uuid.uuid4())  # 使用完整 UUID 避免冲突
            
            self._subscribers[sub_id] = RingQueue(maxsize=self._max_queue_size)
            if event_types:
                self._filters[sub_id] = set(event_types)
            else:
                self._filters[sub_id] = set()  # 空集合表示订阅所有
            
            logger.info("[+] New subscriber: %s, filters=%s, queue_size=%d, total=%d, caller=%s", 
                        sub_id, event_types or "all", self._max_queue_size, 
                        len(self._subscribers), caller_info)
            return sub_id
    
    def unsubscribe(self, subscriber_id: str):
        """取消订阅"""
        import traceback
        # 彻底处理换行，确保单行输出 (VictoriaLogs 兼容)
        raw_stack = ''.join(traceback.format_stack()[-4:-1])
        caller_info = ' | '.join(part.strip() for part in raw_stack.replace('\n', ' | ').split(' | ') if part.strip())
        
        with self._lock:
            q = self._subscribers.pop(subscriber_id, None)
            self._filters.pop(subscriber_id, None)
            
            if q:
                logger.info("[-] Unsubscribed: %s (get_count=%d, dropped=%d, idle=%.1fs), remaining=%d, caller=%s", 
                            subscriber_id, q.get_count, q.dropped_count, q.idle_time,
                            len(self._subscribers), caller_info)
            else:
                logger.warning("[!] Unsubscribe called for non-existent subscriber: %s, caller=%s", 
                              subscriber_id, caller_info)
    
    def dispatch(self, event: PumpingEvent):
        """分发事件给所有匹配的订阅者
        
        使用环形队列，满时自动丢弃最老的事件（保持最新）
        
        优化：
        - RingQueue.put() 是无锁的，只需短暂持有 EventDispatcher 锁获取订阅者快照
        - 延迟日志输出到锁外
        """
        log_messages = []
        
        # 快速获取订阅者快照（短暂持锁）
        with self._lock:
            # 获取订阅者快照
            subscribers_snapshot = list(self._subscribers.items())
            filters_snapshot = dict(self._filters)
        
        # 锁外分发事件（RingQueue.put 是无锁的）
        for sub_id, q in subscribers_snapshot:
            filters = filters_snapshot.get(sub_id, set())
            if not filters or event.event_type in filters:
                old_dropped = q.dropped_count
                q.put(event)
                # 延迟记录日志（每1000次丢弃记录一次）
                if q.dropped_count > old_dropped and q.dropped_count % 1000 == 0:
                    log_messages.append(("warning", 
                        "RingQueue for subscriber %s dropped %d oldest events (keeping newest), idle=%.0fs",
                        sub_id, q.dropped_count, q.idle_time))
        
        # 锁外打印日志，避免阻塞
        for msg in log_messages:
            level, fmt, *args = msg
            if level == "info":
                logger.debug(fmt, *args)
            else:
                logger.warning(fmt, *args)
    
    def dispatch_batch(self, events: List[PumpingEvent]):
        """批量分发事件
        
        适用于高频事件如 TICK，减少锁竞争
        
        优化：
        - 短暂持锁获取订阅者快照
        - 锁外进行事件过滤和分发
        """
        if not events:
            return
        
        log_messages = []
        
        # 快速获取订阅者快照（短暂持锁）
        with self._lock:
            subscribers_snapshot = list(self._subscribers.items())
            filters_snapshot = dict(self._filters)
        
        # 锁外分发事件
        for sub_id, q in subscribers_snapshot:
            filters = filters_snapshot.get(sub_id, set())
            matched_events = [e for e in events if not filters or e.event_type in filters]
            
            if matched_events:
                old_dropped = q.dropped_count
                q.put_batch(matched_events)
                if q.dropped_count > old_dropped and q.dropped_count % 1000 == 0:
                    log_messages.append(("warning", 
                        "RingQueue for subscriber %s dropped %d oldest events (keeping newest), idle=%.0fs",
                        sub_id, q.dropped_count, q.idle_time))
        
        # 锁外打印日志
        for msg in log_messages:
            level, fmt, *args = msg
            if level == "info":
                logger.debug(fmt, *args)
            else:
                logger.warning(fmt, *args)
    
    def get_events(
        self, 
        subscriber_id: str, 
        timeout: float = 1.0,
        max_events: int = 100,
    ) -> Iterator[PumpingEvent]:
        """获取订阅者的事件流（有限制的迭代器）
        
        Args:
            subscriber_id: 订阅者 ID
            timeout: 单次等待超时（秒）
            max_events: 单次调用最多返回的事件数，防止无限阻塞
            
        Yields:
            PumpingEvent
            
        Note:
            这个迭代器是有限的！达到 max_events 或超时后会退出。
            调用方需要循环调用 get_events() 来持续获取事件。
            这样可以让调用方有机会检查连接状态，避免僵尸订阅者。
            
            如果订阅者被移除（僵尸清理），会 yield UNSUBSCRIBED 事件，
            调用方应该检测到这个事件并退出。
        """
        q = self._subscribers.get(subscriber_id)
        if q is None:
            # 订阅者已被移除（可能是僵尸清理），通知调用方退出
            yield PumpingEvent.now(EventType.UNSUBSCRIBED, {"reason": "subscriber_removed"})
            return
        
        event_count = 0
        while event_count < max_events:
            # 每次循环检查订阅者是否仍然存在
            if subscriber_id not in self._subscribers:
                yield PumpingEvent.now(EventType.UNSUBSCRIBED, {"reason": "zombie_cleanup"})
                return
            
            try:
                event = q.get(timeout=timeout)
                yield event
                event_count += 1
            except queue.Empty:
                # 超时，更新 _last_get_time 表示消费者仍然活跃
                # 否则 zombie cleaner 会因为 idle_time 过大而误杀活跃订阅者
                q.touch()
                # 发送心跳并退出，让调用方检查连接状态
                yield PumpingEvent.now(EventType.HEARTBEAT)
                return  # 关键：超时后退出，避免无限阻塞
    
    def subscriber_count(self) -> int:
        """获取订阅者数量"""
        return len(self._subscribers)
    
    def get_stats(self) -> Dict[str, Any]:
        """获取订阅者统计信息"""
        with self._lock:
            stats = {
                "subscriber_count": len(self._subscribers),
                "max_queue_size": self._max_queue_size,
                "subscribers": {}
            }
            for sub_id, q in self._subscribers.items():
                stats["subscribers"][sub_id] = {
                    "queue_size": q.qsize(),
                    "dropped_count": q.dropped_count,
                    "idle_time": round(q.idle_time, 1),
                    "get_count": q.get_count,
                }
            return stats


class PumpingManager:
    """Pumping 模式管理器
    
    管理 MT5 Pumping 模式连接和事件处理
    """
    
    # Pumping 模式常量 (来自 MT5 官方文档)
    # https://support.metaquotes.net/en/docs/mt5/api/managerapi_python
    # 这些是 IntFlag 枚举，可以组合使用 (用 | 运算符)
    PUMP_MODE_USERS = 0x00000001          # 用户数据推送
    PUMP_MODE_ACTIVITY = 0x00000002       # 用户在线活动推送
    PUMP_MODE_MAIL = 0x00000004           # 邮件推送
    PUMP_MODE_ORDERS = 0x00000008         # 订单推送
    PUMP_MODE_NEWS = 0x00000020           # 新闻推送
    PUMP_MODE_POSITIONS = 0x00000080      # 持仓推送
    PUMP_MODE_GROUPS = 0x00000100         # 用户组配置推送
    PUMP_MODE_SYMBOLS = 0x00000200        # 品种配置推送 (用于接收 Tick)
    PUMP_MODE_HOLIDAYS = 0x00000800       # 节假日配置推送
    PUMP_MODE_TIME = 0x00001000           # 时间配置推送
    PUMP_MODE_GATEWAYS = 0x00002000       # 网关配置推送
    PUMP_MODE_REQUESTS = 0x00004000       # 请求队列推送
    PUMP_MODE_PLUGINS = 0x00008000        # 插件配置推送
    PUMP_MODE_CLIENTS = 0x00010000        # 客户端推送
    PUMP_MODE_SUBSCRIPTIONS = 0x00020000  # 订阅配置推送
    PUMP_MODE_FULL = 0xffffffff           # 推送所有数据
    
    PUMP_MODES = {
        "none": 0,                       # 不启用 pumping (直连服务使用)
        "full": PUMP_MODE_FULL,
        "all": PUMP_MODE_FULL,           # "all" 作为 "full" 的别名
        "users": PUMP_MODE_USERS,
        # "orders" 模式包含订单+持仓，这是交易推送的完整需求
        "orders": PUMP_MODE_ORDERS | PUMP_MODE_POSITIONS,
        "positions": PUMP_MODE_POSITIONS,
        "symbols": PUMP_MODE_SYMBOLS,
        "quotes": PUMP_MODE_SYMBOLS,     # "quotes" 映射到 SYMBOLS
        "groups": PUMP_MODE_GROUPS,
        # 组合模式: orders + groups (适合跟单服务)
        "orders_groups": PUMP_MODE_ORDERS | PUMP_MODE_GROUPS | PUMP_MODE_USERS,
        # 完整交易模式：订单+持仓+用户（适合 pushgw）
        "trades": PUMP_MODE_ORDERS | PUMP_MODE_POSITIONS | PUMP_MODE_USERS,
    }
    
    def __init__(
        self,
        server: str,
        login: int,
        password: str,
        pump_mode: str = "orders",
        reconnect_interval: float = 5.0,
        dispatcher: Optional[EventDispatcher] = None,
    ):
        """初始化 Pumping 管理器
        
        Args:
            server: MT5 服务器地址
            login: Manager 登录号
            password: Manager 密码
            pump_mode: 模式 (full, users, orders, positions, quotes)
            reconnect_interval: 重连间隔
            dispatcher: 事件分发器
        """
        self.server = server
        self.login = login
        self.password = password
        self.pump_mode = self.PUMP_MODES.get(pump_mode, self.PUMP_MODE_ORDERS)
        self.reconnect_interval = reconnect_interval
        
        self._dispatcher = dispatcher or EventDispatcher()
        self._api: Optional[mt5manager.ManagerAPI] = None
        self._running = False
        self._connected = False
        self._thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        
        # 各类 Sink 回调对象
        self._tick_sink: Optional["TickSink"] = None
        self._user_sink: Optional["UserSink"] = None
        self._order_sink: Optional["OrderSink"] = None
        self._position_sink: Optional["PositionSink"] = None
        self._deal_sink: Optional["DealSink"] = None
        
        # 快照状态（用于检测变化）
        self._last_orders: Dict[int, dict] = {}
        self._last_positions: Dict[int, dict] = {}
        self._last_account: Dict[int, dict] = {}  # login -> 最新账户数据（来自 margin_check）
        self._watch_symbols: List[str] = ['EURUSD', 'GBPUSD', 'USDJPY']
        self._auto_load_symbols = False  # 是否自动加载所有品种
        
        # 行情节流：只发送价格有变化的品种
        self._last_ticks: Dict[str, tuple] = {}  # symbol -> (bid, ask)
        self._quote_throttle_interval = float(os.getenv("MT5_QUOTE_THROTTLE_MS", "100")) / 1000  # 默认100ms
        self._last_quote_dispatch = 0.0
        
        # Margin Call 监控状态
        self._margin_call_level = float(os.getenv("MT5_MARGIN_CALL_LEVEL", "50"))  # 默认 50%
        self._stop_out_level = float(os.getenv("MT5_STOP_OUT_LEVEL", "30"))  # 默认 30%
        self._last_margin_status: Dict[int, str] = {}  # login -> 'normal'/'margin_call'/'stop_out'
        self._margin_check_interval = 5.0  # 每 5 秒检查一次
        self._last_margin_check = 0.0
        
        logger.info(
            "PumpingManager initialized: server=%s, login=%d, mode=%s",
            server, login, pump_mode
        )
    
    @classmethod
    def from_env(cls, dispatcher: Optional[EventDispatcher] = None) -> "PumpingManager":
        """从环境变量创建
        
        环境变量:
        - MT5_ACCESS_SERVER: MT5 服务器地址
        - MT5_PORT: MT5 端口 (默认 443)
        - MANAGER_LOGIN: 登录账号
        - MANAGER_PASSWORD: 登录密码
        - MT5_PUMPING_MODE: pump 模式 (orders/quotes/full/all)
        - MT5_WATCH_SYMBOLS: 监控的品种列表 (逗号分隔, 或 "all" 自动加载所有品种)
        """
        # 服务器地址
        server = os.environ.get("MT5_ACCESS_SERVER", "")
        
        # 如果 server 不包含端口，添加端口
        if server and ":" not in server:
            port = int(os.environ.get("MT5_PORT", 443))
            server = f"{server}:{port}"
        
        # 登录凭据
        login = int(os.environ.get("MANAGER_LOGIN", "0"))
        password = os.environ.get("MANAGER_PASSWORD", "")
        
        # 监控品种
        watch_symbols_env = os.environ.get("MT5_WATCH_SYMBOLS", "all")
        
        instance = cls(
            server=server,
            login=login,
            password=password,
            pump_mode=os.environ.get("MT5_PUMPING_MODE", "orders"),
            reconnect_interval=float(os.environ.get("MT5_PUMPING_RECONNECT_INTERVAL", "5")),
            dispatcher=dispatcher,
        )
        
        # 设置监控品种
        if watch_symbols_env.lower() == "all":
            instance._auto_load_symbols = True
            logger.info("MT5_WATCH_SYMBOLS=all, will auto-load all symbols on connect")
        else:
            symbols = [s.strip() for s in watch_symbols_env.split(",") if s.strip()]
            if symbols:
                instance._watch_symbols = symbols
                logger.info("MT5_WATCH_SYMBOLS set to %d symbols: %s", len(symbols), symbols[:10])
        
        return instance
    
    @property
    def dispatcher(self) -> EventDispatcher:
        return self._dispatcher
    
    @property
    def is_running(self) -> bool:
        return self._running
    
    @property
    def is_connected(self) -> bool:
        return self._connected
    
    @property
    def api(self) -> Optional[mt5manager.ManagerAPI]:
        """获取 ManagerAPI 实例（带 pump_mode 的长连接）
        
        PumpingManager 的连接使用了 pump_mode (包含 PUMP_MODE_USERS)，
        支持 UserGet/UserAccountGet 等需要 pump 的方法。
        
        QueryService 使用此 API 来查询用户和账户信息。
        
        Returns:
            已连接的 ManagerAPI 实例，未连接时返回 None
        """
        if self._connected and self._api:
            return self._api
        return None

    def get_positions(self, login: int):
        """通过 Pump 本地缓存获取持仓（零网络延迟）
        
        使用 PositionGet 从本地 Pump 数据库读取，而非 PositionRequest 网络 RPC。
        要求连接已启用 PUMP_MODE_POSITIONS。
        
        文档: "启用 Pump 后可通过 Get/Next 方法快速访问本地数据库"
        
        Args:
            login: 用户登录号
            
        Returns:
            list[MTPosition]: 持仓列表
            None: 连接不可用或 pump 未启用 POSITIONS 模式
        """
        if not self._connected or not self._api:
            logger.debug("get_positions: pump not connected")
            return None
        
        # 检查是否启用了 PUMP_MODE_POSITIONS
        if not (self.pump_mode & self.PUMP_MODE_POSITIONS):
            logger.debug("get_positions: PUMP_MODE_POSITIONS not enabled (mode=0x%x)", self.pump_mode)
            return None
        
        try:
            result = self._api.PositionGet(login)
            # PositionGet 返回 list[MTPosition] 或 False/None
            if result is False or result is None:
                # False = API 失败（可能 login 无持仓，也可能内部错误）
                # 返回空列表而非 None，表示 "成功读取，无数据"
                logger.debug("get_positions: PositionGet returned %s for login=%s", result, login)
                return []
            return result
        except Exception as e:
            logger.warning("get_positions: PositionGet failed for login=%s: %s", login, e)
            return None
    
    def start(self, wait_for_connection: bool = True, timeout: float = 30.0):
        """启动 Pumping 模式
        
        启动两个独立线程：
        1. 主线程：处理订单、持仓、Margin Call
        2. 行情线程：独立轮询行情，避免阻塞主线程
        
        Args:
            wait_for_connection: 是否等待连接完成
            timeout: 等待连接超时时间（秒）
        """
        if self._running:
            logger.warning("PumpingManager already running")
            return
        
        if not MT5_AVAILABLE:
            logger.error("MT5Manager not available, cannot start pumping")
            return
        
        self._running = True
        self._stop_event.clear()
        
        # 主线程：订单、持仓、Margin Call
        self._thread = threading.Thread(target=self._run_loop, daemon=True, name="PumpingMain")
        self._thread.start()
        
        # 行情线程：独立轮询，避免阻塞
        self._quote_thread = threading.Thread(target=self._run_quote_loop, daemon=True, name="PumpingQuotes")
        self._quote_thread.start()
        
        logger.info("PumpingManager started (main + quotes threads)")
        
        # 等待连接完成
        if wait_for_connection:
            start_time = time.time()
            while not self._connected and (time.time() - start_time) < timeout:
                time.sleep(0.5)
            
            if self._connected:
                logger.info("PumpingManager connected successfully")
            else:
                logger.warning("PumpingManager connection not ready after %.1fs (will retry in background)", timeout)
    
    def stop(self):
        """停止 Pumping 模式"""
        if not self._running:
            return
        
        self._running = False
        self._stop_event.set()
        
        if self._thread:
            self._thread.join(timeout=5)
        
        if hasattr(self, '_quote_thread') and self._quote_thread:
            self._quote_thread.join(timeout=5)
        
        self._disconnect()
        logger.info("PumpingManager stopped")
    
    def _connect(self) -> bool:
        """连接到 MT5"""
        try:
            self._api = mt5manager.ManagerAPI()
            
            # 连接 - Connect 返回 bool，参数是位置参数
            # Connect(server, login, password, pump_mode, timeout_ms)
            if not self._api.Connect(
                self.server,
                self.login,
                self.password,
                self.pump_mode,
                120000  # timeout_ms
            ):
                error_msg = mt5manager.LastError() if hasattr(mt5manager, 'LastError') else "Unknown error"
                logger.error("MT5 connect failed: %s (server=%s, login=%s)", 
                           error_msg, self.server, self.login)
                return False
            
            # ========== 关键: 添加品种到监控列表 ==========
            # 根据 MT5 API 文档, 接收 Tick 前必须调用 SelectedAdd
            # 否则不会收到该品种的 Tick 推送
            logger.debug("pump_mode=%s, PUMP_MODE_FULL=%s, checking if should add symbols...",
                       self.pump_mode, self.PUMP_MODE_FULL)
            
            # 无论什么模式，都调用 SelectedAdd 来获取行情
            # 这是必须的，否则 TickLast 会返回 False
            self._add_symbols_to_selected()
            
            # ========== 订阅所有回调 ==========
            # 根据 pump_mode 订阅对应的事件回调
            self._subscribe_all()
            
            self._connected = True
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.CONNECTED,
                {"server": self.server, "login": self.login}
            ))
            logger.info("MT5 Pumping connected")
            return True
            
        except Exception as e:
            logger.exception("MT5 connect exception: %s", e)
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.ERROR,
                {"error": str(e)}
            ))
            return False
    
    def _add_symbols_to_selected(self):
        """将监控品种添加到 MT5 品种列表
        
        根据 MT5 API 文档:
        > 接收某一品种的 Tick 行情或者 OrderBook 深度行情前,
        > 请先调用本方法将品种添加到品种监控列表
        """
        logger.debug("_add_symbols_to_selected: starting, auto_load=%s, api=%s",
                   self._auto_load_symbols, self._api is not None)
        if not self._api:
            logger.warning("_add_symbols_to_selected: no API, returning")
            return
        
        # 如果设置了自动加载所有品种，尝试使用 SelectedAddAll()
        if self._auto_load_symbols:
            logger.debug("_add_symbols_to_selected: auto_load_symbols=True, checking SelectedAddAll...")
            if hasattr(self._api, 'SelectedAddAll'):
                try:
                    result = self._api.SelectedAddAll()
                    logger.debug("SelectedAddAll() returned: %s (type=%s)", result, type(result).__name__)
                    # SelectedAddAll 成功后，加载品种名称到 _watch_symbols
                    self._load_all_symbols()
                    # 不要 return，继续尝试 SelectedAddBatch 确保所有品种都被添加
                except Exception as e:
                    logger.warning("SelectedAddAll failed: %s, falling back to manual add", e)
            else:
                logger.warning("SelectedAddAll not available in API")
            self._load_all_symbols()
        
        # 获取要监控的品种
        symbols = self._watch_symbols
        
        # 尝试批量添加 SelectedAddBatch(symbols)
        if hasattr(self._api, 'SelectedAddBatch'):
            try:
                result = self._api.SelectedAddBatch(symbols)
                logger.debug("SelectedAddBatch(%d symbols) returned: %s", len(symbols), result)
                return
            except Exception as e:
                logger.warning("SelectedAddBatch failed: %s, falling back to single add", e)
        
        # 回退到逐个添加
        added_count = 0
        failed_count = 0
        
        for symbol in symbols:
            try:
                if hasattr(self._api, 'SelectedAdd'):
                    # 根据 MT5 文档，成功返回 True，失败返回 False
                    if self._api.SelectedAdd(symbol):
                        added_count += 1
                    else:
                        failed_count += 1
                        if failed_count <= 5:  # 只打印前5个错误
                            logger.warning("SelectedAdd(%s) failed", symbol)
                else:
                    logger.warning("SelectedAdd not available in API")
                    break
            except Exception as e:
                failed_count += 1
                if failed_count <= 5:
                    logger.warning("SelectedAdd error for %s: %s", symbol, e)
        
        logger.info("SelectedAdd complete: added=%d, failed=%d, total=%d", 
                   added_count, failed_count, len(symbols))
    
    def _load_all_symbols(self):
        """设置默认监控品种列表
        
        ManagerAPI 的 SymbolRequest/SymbolTotal 等方法不可用，
        只能使用预定义的品种列表。品种列表通过 AdminAPI GetAllSymbols 获取。
        """
        if not self._api:
            return
        
        # 完整的品种列表 (312个，通过 AdminAPI GetAllSymbols 获取)
        all_symbols = [
            # 股票 - NASDAQ
            "AAPL.NAS", "AMZN.NAS", "AVGO.NAS", "COST.NAS", "GOOG.NAS", "META.NAS", 
            "MSFT.NAS", "NFLX.NAS", "NVDA.NAS", "TSLA.NAS",
            # 股票 - NYSE
            "BRKB.NYS", "JNJ.NYS", "JPM.NYS", "LLY.NYS", "MA.NYS", "ORCL.NYS", 
            "PG.NYS", "V.NYS", "WMT.NYS", "XOM.NYS",
            # 加密货币
            "ADAUSD", "ADAUSD.c", "BCHUSD", "BCHUSD.c", "BNBUSD", "BNBUSD.c",
            "BTCUSD", "BTCUSD.c", "DOGEUSD", "DOGEUSD.c", "DOTUSD", "DOTUSD.c",
            "ETHUSD", "ETHUSD.c", "LNKUSD", "LNKUSD.c", "LTCUSD", "LTCUSD.c",
            "UNIUSD", "UNIUSD.c", "XLMUSD", "XLMUSD.c", "XRPUSD", "XRPUSD.c",
            "XTZUSD", "XTZUSD.c",
            # 外汇 - AUD
            "AUDCAD", "AUDCAD.PRO", "AUDCAD.a", "AUDCAD.c",
            "AUDCHF", "AUDCHF.PRO", "AUDCHF.a", "AUDCHF.c",
            "AUDJPY", "AUDJPY.PRO", "AUDJPY.a", "AUDJPY.c",
            "AUDNZD", "AUDNZD.PRO", "AUDNZD.a", "AUDNZD.c",
            "AUDSGD", "AUDSGD.PRO", "AUDSGD.a", "AUDSGD.c",
            "AUDUSD", "AUDUSD.PRO", "AUDUSD.a", "AUDUSD.c",
            # 外汇 - CAD
            "CADCHF", "CADCHF.PRO", "CADCHF.a", "CADCHF.c",
            "CADJPY", "CADJPY.PRO", "CADJPY.a", "CADJPY.c",
            "CADSGD", "CADSGD.PRO", "CADSGD.a", "CADSGD.c",
            # 外汇 - CHF
            "CHFJPY", "CHFJPY.PRO", "CHFJPY.a", "CHFJPY.c",
            "CHFSGD", "CHFSGD.PRO", "CHFSGD.a", "CHFSGD.c",
            # 外汇 - EUR
            "EURAUD", "EURAUD.PRO", "EURAUD.a", "EURAUD.c",
            "EURCAD", "EURCAD.PRO", "EURCAD.a", "EURCAD.c",
            "EURCHF", "EURCHF.PRO", "EURCHF.a", "EURCHF.c",
            "EURGBP", "EURGBP.PRO", "EURGBP.a", "EURGBP.c",
            "EURHUF", "EURHUF.PRO",
            "EURJPY", "EURJPY.PRO", "EURJPY.a", "EURJPY.c",
            "EURNOK", "EURNOK.PRO", "EURNOK.a", "EURNOK.c",
            "EURNZD", "EURNZD.PRO", "EURNZD.a", "EURNZD.c",
            "EURPLN", "EURPLN.PRO",
            "EURSEK", "EURSEK.PRO", "EURSEK.a", "EURSEK.c",
            "EURSGD", "EURSGD.PRO", "EURSGD.a", "EURSGD.c",
            "EURTRY", "EURTRY.PRO", "EURTRY.a",
            "EURUSD", "EURUSD.PRO", "EURUSD.a", "EURUSD.c", "EURUSD.ne",
            "EURZAR", "EURZAR.PRO",
            # 外汇 - GBP
            "GBPAUD", "GBPAUD.PRO", "GBPAUD.a", "GBPAUD.c",
            "GBPCAD", "GBPCAD.PRO", "GBPCAD.a", "GBPCAD.c",
            "GBPCHF", "GBPCHF.PRO", "GBPCHF.a", "GBPCHF.c",
            "GBPJPY", "GBPJPY.PRO", "GBPJPY.a", "GBPJPY.c",
            "GBPNOK", "GBPNOK.PRO", "GBPNOK.a", "GBPNOK.c",
            "GBPNZD", "GBPNZD.PRO", "GBPNZD.a", "GBPNZD.c",
            "GBPSGD", "GBPSGD.PRO", "GBPSGD.a", "GBPSGD.c",
            "GBPUSD", "GBPUSD.PRO", "GBPUSD.a", "GBPUSD.c",
            # 外汇 - NZD
            "NZDCAD", "NZDCAD.PRO", "NZDCAD.a", "NZDCAD.c",
            "NZDCHF", "NZDCHF.PRO", "NZDCHF.a", "NZDCHF.c",
            "NZDJPY", "NZDJPY.PRO", "NZDJPY.a", "NZDJPY.c",
            "NZDSGD", "NZDSGD.PRO", "NZDSGD.a", "NZDSGD.c",
            "NZDUSD", "NZDUSD.PRO", "NZDUSD.a", "NZDUSD.c",
            # 外汇 - SGD
            "SGDJPY", "SGDJPY.PRO", "SGDJPY.a", "SGDJPY.c",
            # 外汇 - USD
            "USDCAD", "USDCAD.PRO", "USDCAD.a", "USDCAD.c",
            "USDCHF", "USDCHF.PRO", "USDCHF.a", "USDCHF.c",
            "USDCNH", "USDCNH.PRO", "USDCNH.a", "USDCNH.c",
            "USDCZK", "USDCZK.PRO",
            "USDDCC", "USDDKK", "USDDKK.PRO",
            "USDHKD", "USDHKD.PRO", "USDHKD.a", "USDHKD.c",
            "USDHUF", "USDHUF.PRO",
            "USDJPY", "USDJPY.PRO", "USDJPY.a", "USDJPY.c",
            "USDMXN", "USDMXN.PRO", "USDMXN.a", "USDMXN.c",
            "USDNOK", "USDNOK.PRO", "USDNOK.a", "USDNOK.c",
            "USDPLN", "USDPLN.PRO",
            "USDRUB", "USDRUB.PRO",
            "USDSEK", "USDSEK.PRO", "USDSEK.a", "USDSEK.c",
            "USDSGD", "USDSGD.PRO", "USDSGD.a", "USDSGD.c",
            "USDTHB", "USDTHB.PRO",
            "USDTRY", "USDTRY.PRO", "USDTRY.a",
            "USDUSC",
            "USDZAR", "USDZAR.PRO",
            # 贵金属
            "GAUCNH", "GAUCNH.PRO", "GAUUSD", "GAUUSD.PRO",
            "XAGUSD", "XAGUSD.PRO", "XAGUSD.a", "XAGUSD.c",
            "XAUCNH", "XAUCNH.PRO",
            "XAUEUR", "XAUEUR.PRO", "XAUEUR.a", "XAUEUR.c",
            "XAUUSD", "XAUUSD.PRO", "XAUUSD.a", "XAUUSD.c", "XAUUSD.ne",
            "XPDUSD", "XPDUSD.PRO", "XPTUSD", "XPTUSD.PRO",
            # 原油
            "UKOIL", "UKOIL.a", "UKOIL.c",
            "USOIL", "USOIL.a", "USOIL.c",
            # 指数
            "AUS200", "AUS200.a", "AUS200.c",
            "CNA50",
            "DAX40", "DAX40.a", "DAX40.c",
            "DOWJ30", "DOWJ30.a", "DOWJ30.c",
            "DXY",
            "ES35",
            "EUSTX50", "EUSTX50.a",
            "FR40",
            "FTSE100", "FTSE100.a", "FTSE100.c",
            "HK50", "HK50.a",
            "IDX.HK.50", "IDX.US.100", "IDX.US.30",
            "JP225", "JP225.a",
            "NAS100", "NAS100.a", "NAS100.c",
            "SPX500", "SPX500.a", "SPX500.c",
            "VIX",
        ]
        
        self._watch_symbols = all_symbols
        self._auto_load_symbols = False
        logger.info("Using complete symbols list: %d symbols", len(all_symbols))
    
    def _disconnect(self):
        """断开连接"""
        # 取消所有订阅
        self._unsubscribe_all()
        
        if self._api:
            try:
                self._api.Disconnect()
            except Exception:
                pass
            self._api = None
        
        # 清理状态快照，释放内存，避免断连后残留
        old_orders = len(self._last_orders)
        old_positions = len(self._last_positions)
        old_margin = len(self._last_margin_status)
        old_ticks = len(self._last_ticks)
        self._last_orders.clear()
        self._last_positions.clear()
        self._last_margin_status.clear()
        self._last_account.clear()
        self._last_ticks.clear()
        if old_orders or old_positions or old_margin or old_ticks:
            logger.info("Cleared state on disconnect: orders=%d, positions=%d, margin_status=%d, ticks=%d",
                       old_orders, old_positions, old_margin, old_ticks)
        
        if self._connected:
            self._connected = False
            self._dispatcher.dispatch(PumpingEvent.now(EventType.DISCONNECTED))
    
    def _subscribe_ticks(self):
        """订阅 Tick 回调
        
        使用 TickSubscribe 可以实时接收 tick 和 tick_stat 推送，
        比轮询 TickLast 更高效。
        """
        if not self._api:
            return
        
        if not hasattr(self._api, 'TickSubscribe'):
            logger.info("TickSubscribe not available, will use polling mode")
            return
        
        try:
            self._tick_sink = TickSink(self._dispatcher)
            if self._api.TickSubscribe(self._tick_sink):
                logger.info("TickSubscribe successful, will receive OnTick/OnTickStat callbacks")
            else:
                error = mt5manager.LastError() if hasattr(mt5manager, 'LastError') else "Unknown"
                logger.warning("TickSubscribe failed: %s", error)
                self._tick_sink = None
        except Exception as e:
            logger.warning("TickSubscribe error: %s", e)
            self._tick_sink = None
    
    def _subscribe_users(self):
        """订阅用户变更回调
        
        使用 UserSubscribe 接收用户新增/修改/删除事件。
        需要 PUMP_MODE_USERS 模式。
        """
        if not self._api:
            return
        
        if not hasattr(self._api, 'UserSubscribe'):
            logger.info("UserSubscribe not available")
            return
        
        try:
            self._user_sink = UserSink(self._dispatcher)
            if self._api.UserSubscribe(self._user_sink):
                logger.info("UserSubscribe successful")
            else:
                error = mt5manager.LastError() if hasattr(mt5manager, 'LastError') else "Unknown"
                logger.warning("UserSubscribe failed: %s", error)
                self._user_sink = None
        except Exception as e:
            logger.warning("UserSubscribe error: %s", e)
            self._user_sink = None
    
    def _subscribe_orders(self):
        """订阅订单变更回调
        
        使用 OrderSubscribe 接收订单新增/修改/删除事件。
        需要 PUMP_MODE_ORDERS 模式。
        """
        if not self._api:
            logger.warning("_subscribe_orders: no API connection")
            return
        
        if not hasattr(self._api, 'OrderSubscribe'):
            logger.warning("OrderSubscribe not available in MT5Manager API, will use polling mode")
            return
        
        try:
            self._order_sink = OrderSink(self._dispatcher)
            logger.info("Calling OrderSubscribe with sink: %s", self._order_sink)
            result = self._api.OrderSubscribe(self._order_sink)
            logger.info("OrderSubscribe returned: %s (type=%s)", result, type(result).__name__)
            if result:
                logger.info("OrderSubscribe successful - order events will be pushed")
            else:
                error = mt5manager.LastError() if hasattr(mt5manager, 'LastError') else "Unknown"
                logger.warning("OrderSubscribe failed: %s", error)
                self._order_sink = None
        except Exception as e:
            logger.error("OrderSubscribe error: %s", e, exc_info=True)
            self._order_sink = None
    
    def _subscribe_positions(self):
        """订阅持仓变更回调
        
        使用 PositionSubscribe 接收持仓新增/修改/删除事件。
        需要 PUMP_MODE_POSITIONS 模式。
        """
        if not self._api:
            logger.warning("_subscribe_positions: no API connection")
            return
        
        if not hasattr(self._api, 'PositionSubscribe'):
            logger.warning("PositionSubscribe not available in MT5Manager API, will use polling mode")
            return
        
        try:
            self._position_sink = PositionSink(self._dispatcher)
            logger.info("Calling PositionSubscribe with sink: %s", self._position_sink)
            result = self._api.PositionSubscribe(self._position_sink)
            logger.info("PositionSubscribe returned: %s (type=%s)", result, type(result).__name__)
            if result:
                logger.info("PositionSubscribe successful - position events will be pushed")
            else:
                error = mt5manager.LastError() if hasattr(mt5manager, 'LastError') else "Unknown"
                logger.warning("PositionSubscribe failed: %s", error)
                self._position_sink = None
        except Exception as e:
            logger.error("PositionSubscribe error: %s", e, exc_info=True)
            self._position_sink = None
    
    def _subscribe_deals(self):
        """订阅成交回调
        
        使用 DealSubscribe 接收成交事件。
        成交通常与订单关联，在订单成交时触发。
        """
        if not self._api:
            logger.warning("_subscribe_deals: no API connection")
            return
        
        if not hasattr(self._api, 'DealSubscribe'):
            logger.warning("DealSubscribe not available in MT5Manager API")
            return
        
        try:
            self._deal_sink = DealSink(self._dispatcher)
            logger.info("Calling DealSubscribe with sink: %s", self._deal_sink)
            result = self._api.DealSubscribe(self._deal_sink)
            logger.info("DealSubscribe returned: %s (type=%s)", result, type(result).__name__)
            if result:
                logger.info("DealSubscribe successful - deal events will be pushed")
            else:
                error = mt5manager.LastError() if hasattr(mt5manager, 'LastError') else "Unknown"
                logger.warning("DealSubscribe failed: %s", error)
                self._deal_sink = None
        except Exception as e:
            logger.error("DealSubscribe error: %s", e, exc_info=True)
            self._deal_sink = None
    
    def _subscribe_all(self):
        """订阅所有事件回调
        
        根据 pump_mode 订阅对应的事件。
        """
        logger.info("_subscribe_all: pump_mode=0x%x, PUMP_MODE_FULL=0x%x, is_full=%s",
                    self.pump_mode, self.PUMP_MODE_FULL, self.pump_mode == self.PUMP_MODE_FULL)
        
        # 始终订阅 Tick（行情是主要功能）
        self._subscribe_ticks()
        
        # 根据 pump_mode 订阅其他事件
        if self.pump_mode == self.PUMP_MODE_FULL:
            # 全模式：订阅所有
            logger.info("Full mode: subscribing to all event types")
            self._subscribe_users()
            self._subscribe_orders()
            self._subscribe_positions()
            self._subscribe_deals()
        else:
            # 按需订阅
            logger.info("Partial mode: USERS=%s, ORDERS=%s, POSITIONS=%s",
                       bool(self.pump_mode & self.PUMP_MODE_USERS),
                       bool(self.pump_mode & self.PUMP_MODE_ORDERS),
                       bool(self.pump_mode & self.PUMP_MODE_POSITIONS))
            if self.pump_mode & self.PUMP_MODE_USERS:
                self._subscribe_users()
            if self.pump_mode & self.PUMP_MODE_ORDERS:
                self._subscribe_orders()
                self._subscribe_deals()  # 成交通常和订单一起
            if self.pump_mode & self.PUMP_MODE_POSITIONS:
                self._subscribe_positions()
        
        logger.info("Subscriptions complete: tick=%s, user=%s, order=%s, position=%s, deal=%s",
                    self._tick_sink is not None,
                    self._user_sink is not None,
                    self._order_sink is not None,
                    self._position_sink is not None,
                    self._deal_sink is not None)
        
        # 轮询模式始终启用作为后备
        logger.debug("[POLL] Polling mode enabled: ORDERS=%s, POSITIONS=%s (pump_mode=0x%x)",
                    bool(self.pump_mode == self.PUMP_MODE_FULL or (self.pump_mode & self.PUMP_MODE_ORDERS)),
                    bool(self.pump_mode == self.PUMP_MODE_FULL or (self.pump_mode & self.PUMP_MODE_POSITIONS)),
                    self.pump_mode)
    
    def _unsubscribe_all(self):
        """取消所有订阅"""
        if not self._api:
            return
        
        # 取消 Tick 订阅
        if self._tick_sink:
            try:
                self._tick_sink.stop()  # 停止 flush 线程
                if hasattr(self._api, 'TickUnsubscribe'):
                    self._api.TickUnsubscribe(self._tick_sink)
            except Exception as e:
                logger.warning("TickUnsubscribe error: %s", e)
            self._tick_sink = None
        
        # 取消 User 订阅
        if self._user_sink:
            try:
                if hasattr(self._api, 'UserUnsubscribe'):
                    self._api.UserUnsubscribe(self._user_sink)
            except Exception as e:
                logger.warning("UserUnsubscribe error: %s", e)
            self._user_sink = None
        
        # 取消 Order 订阅
        if self._order_sink:
            try:
                if hasattr(self._api, 'OrderUnsubscribe'):
                    self._api.OrderUnsubscribe(self._order_sink)
            except Exception as e:
                logger.warning("OrderUnsubscribe error: %s", e)
            self._order_sink = None
        
        # 取消 Position 订阅
        if self._position_sink:
            try:
                if hasattr(self._api, 'PositionUnsubscribe'):
                    self._api.PositionUnsubscribe(self._position_sink)
            except Exception as e:
                logger.warning("PositionUnsubscribe error: %s", e)
            self._position_sink = None
        
        # 取消 Deal 订阅
        if self._deal_sink:
            try:
                if hasattr(self._api, 'DealUnsubscribe'):
                    self._api.DealUnsubscribe(self._deal_sink)
            except Exception as e:
                logger.warning("DealUnsubscribe error: %s", e)
            self._deal_sink = None
        
        logger.info("All subscriptions cancelled")

    def _run_loop(self):
        """主循环"""
        reconnect_attempts = 0
        while self._running and not self._stop_event.is_set():
            try:
                # 连接
                if not self._connected:
                    if not self._connect():
                        reconnect_attempts += 1
                        logger.warning("MT5 connection failed, attempt=%d, retrying in %.1fs",
                                       reconnect_attempts, self.reconnect_interval)
                        self._stop_event.wait(self.reconnect_interval)
                        continue
                    # 连接成功 — 如果是重连，记录恢复信息
                    if reconnect_attempts > 0:
                        logger.info("MT5 Pumping reconnected successfully after %d failed attempts", 
                                   reconnect_attempts)
                    reconnect_attempts = 0  # 连接成功，重置计数器
                
                # 处理事件
                self._process_events()
                
            except Exception as e:
                logger.exception("Pumping loop error: %s", e)
                self._dispatcher.dispatch(PumpingEvent.now(
                    EventType.ERROR,
                    {"error": str(e)}
                ))
                self._disconnect()
                self._stop_event.wait(self.reconnect_interval)
    
    def _process_events(self):
        """处理 Pumping 事件（订单、持仓、Margin Call）
        
        MT5 Pumping 模式通过轮询 API 检测数据变化。
        使用快照对比来检测新增/更新/删除的数据。
        
        注意：行情轮询已移至独立线程 _run_quote_loop()
        """
        # 轮询间隔（0.5秒，降低 CPU 消耗）
        time.sleep(0.5)
        
        # 检查连接状态
        if self._api and hasattr(self._api, 'IsConnected'):
            if not self._api.IsConnected():
                logger.warning("MT5 connection lost")
                self._disconnect()
                return
        
        if not self._api:
            return
        
        try:
            # 根据 pump_mode 处理不同类型的事件
            # ⚠️ 当 Sink 回调已激活时跳过轮询，与 Tick 的互斥逻辑保持一致：
            #   Sink 活跃 → 由推送驱动，不轮询（避免重复事件）
            #   Sink 为 None（订阅失败或断连后清除）→ 轮询兜底
            should_poll_orders = self.pump_mode == self.PUMP_MODE_FULL or (self.pump_mode & self.PUMP_MODE_ORDERS)
            should_poll_positions = self.pump_mode == self.PUMP_MODE_FULL or (self.pump_mode & self.PUMP_MODE_POSITIONS)
            
            if should_poll_orders and self._order_sink is None:
                self._poll_orders()
            
            if should_poll_positions and self._position_sink is None:
                self._poll_positions()
            
            # Margin Call 监控 - 每隔一段时间检查一次
            current_time = time.time()
            if current_time - self._last_margin_check >= self._margin_check_interval:
                self._poll_margin_calls()
                self._last_margin_check = current_time
            
            # 定期记录状态快照大小（每 5 分钟一次），用于内存监控
            state_log_count = getattr(self, '_state_log_count', 0) + 1
            self._state_log_count = state_log_count
            if state_log_count % 600 == 1:  # 600次 x 0.5秒 ≈ 5分钟
                logger.info("[PUMP-STATE] Snapshot sizes: orders=%d, positions=%d, margin_status=%d, ticks=%d",
                           len(self._last_orders), len(self._last_positions),
                           len(self._last_margin_status), len(self._last_ticks))
            
            # 行情轮询已移至独立线程，不再在主循环中处理
                
        except Exception as e:
            logger.warning("Error processing events: %s", e, exc_info=True)
    
    def _run_quote_loop(self):
        """行情轮询独立线程
        
        独立于主循环运行，避免阻塞订单/持仓处理。
        使用 _quote_throttle_interval 控制轮询频率。
        
        ⚠️ 当 TickSink 回调可用时，跳过轮询避免重复产生 TICK 事件。
        TickSink 通过 MT5 推送实时接收 tick，再轮询会导致事件量翻倍，
        引发 RingQueue 洪水和 GIL 争抢，最终服务卡死。
        """
        logger.info("Quote polling thread started")
        
        while self._running and not self._stop_event.is_set():
            try:
                # 等待连接建立
                if not self._connected or not self._api:
                    self._stop_event.wait(1.0)
                    continue
                
                # 当 TickSink 回调已激活时，暂停轮询，完全由回调驱动
                # 不能 return 退出线程——断连重连后 TickSink 可能失败，
                # 需要本线程恢复轮询作为后备
                if self._tick_sink is not None:
                    if not getattr(self, '_tick_sink_logged', False):
                        logger.debug("TickSink active, quote polling paused (callback mode)")
                        self._tick_sink_logged = True
                    self._stop_event.wait(5.0)
                    continue
                
                # TickSink 不再活跃（断连后被清除），恢复轮询
                if getattr(self, '_tick_sink_logged', False):
                    logger.debug("TickSink inactive, quote polling resumed")
                    self._tick_sink_logged = False
                
                # 轮询行情（仅在无 TickSink 时作为后备）
                self._poll_quotes()
                
                # 控制轮询频率 — 使用 stop_event.wait 替代 sleep，
                # 可被 stop() 快速唤醒而不必等完整 interval
                self._stop_event.wait(self._quote_throttle_interval)
                
            except Exception as e:
                logger.warning("Quote loop error: %s", e)
                self._stop_event.wait(1.0)
        
        logger.info("Quote polling thread stopped")
    
    def _poll_orders(self):
        """轮询订单变化"""
        try:
            # 获取当前所有订单 (使用 OrderRequestOpen 获取活跃订单)
            if not hasattr(self._api, 'OrderRequestOpen'):
                logger.warning("OrderRequestOpen not available in MT5Manager API")
                return
            
            orders = self._api.OrderRequestOpen(0)  # 0 = 所有用户
            
            # 详细日志：每分钟输出一次轮询状态
            poll_count = getattr(self, '_poll_count', 0) + 1
            self._poll_count = poll_count
            if poll_count % 120 == 1:  # 每分钟（120次 x 0.5秒）
                # 获取 API 错误信息
                last_error = ""
                if hasattr(mt5manager, 'LastError'):
                    last_error = mt5manager.LastError()
                logger.debug("[POLL] Order polling active: orders=%s, last_orders=%d, api_connected=%s, last_error=%s", 
                           len(orders) if orders else 0, len(self._last_orders),
                           self._connected, last_error)
            
            if not orders:
                # 没有活跃订单
                if self._last_orders:
                    # 之前有订单，现在没有了 -> 批量推送删除事件
                    logger.debug("[POLL] All orders cleared, pushing %d DELETE events", len(self._last_orders))
                    events = [PumpingEvent.now(EventType.ORDER_DELETE, {"order_id": oid, "login": data.get("login", 0)})
                              for oid, data in self._last_orders.items()]
                    self._last_orders = {}
                    self._dispatcher.dispatch_batch(events)
                return
            
            # 处理订单
            current_orders = {}
            for order in orders:
                order_id = getattr(order, 'Order', 0)
                if order_id:
                    current_orders[order_id] = _order_to_dict(order)
            
            # 调试：订单数量变化
            if len(current_orders) != len(self._last_orders):
                logger.debug("[POLL] Order count changed: %d -> %d (ids: %s)", 
                           len(self._last_orders), len(current_orders),
                           list(current_orders.keys())[-5:] if current_orders else [])
            
            # 批量检测变化，收集所有事件后一次性分发
            batch_events = []
            for order_id, order_data in current_orders.items():
                if order_id not in self._last_orders:
                    # 新订单
                    logger.debug("[POLL] NEW ORDER detected by polling: order=%s, login=%s", 
                               order_id, order_data.get('login'))
                    batch_events.append(PumpingEvent.now(EventType.ORDER_ADD, order_data))
                elif self._last_orders[order_id] != order_data:
                    # 订单更新
                    batch_events.append(PumpingEvent.now(EventType.ORDER_UPDATE, order_data))
            
            # 检测删除
            for order_id in self._last_orders:
                if order_id not in current_orders:
                    last = self._last_orders[order_id]
                    batch_events.append(PumpingEvent.now(EventType.ORDER_DELETE, {
                        "order_id": order_id,
                        "login": last.get("login", 0),
                    }))
            
            # 先更新缓存，再分发事件，确保 bridge 读到的快照已是最新
            self._last_orders = current_orders

            # 批量分发，减少锁竞争
            if batch_events:
                self._dispatcher.dispatch_batch(batch_events)
        except Exception as e:
            logger.debug("Order polling error: %s", e)
    
    def _poll_positions(self):
        """轮询持仓变化"""
        try:
            if not hasattr(self._api, 'PositionRequest'):
                return
            
            positions = self._api.PositionRequest(0)  # 0 = 所有用户
            
            if not positions:
                # 没有活跃持仓
                if self._last_positions:
                    logger.debug("[POLL] All positions cleared, pushing %d DELETE events", len(self._last_positions))
                    events = [PumpingEvent.now(EventType.POSITION_DELETE, {"position_id": pid})
                              for pid in self._last_positions]
                    self._dispatcher.dispatch_batch(events)
                    self._last_positions = {}
                return
            
            current_positions = {}
            for pos in positions:
                pos_id = getattr(pos, 'Position', 0)
                if pos_id:
                    current_positions[pos_id] = _position_to_dict(pos)
            
            # 批量检测变化，收集所有事件后一次性分发
            batch_events = []
            for pos_id, pos_data in current_positions.items():
                if pos_id not in self._last_positions:
                    batch_events.append(PumpingEvent.now(EventType.POSITION_ADD, pos_data))
                elif self._last_positions[pos_id] != pos_data:
                    batch_events.append(PumpingEvent.now(EventType.POSITION_UPDATE, pos_data))
            
            for pos_id in self._last_positions:
                if pos_id not in current_positions:
                    last = self._last_positions[pos_id]
                    batch_events.append(PumpingEvent.now(EventType.POSITION_DELETE, {
                        "position_id": pos_id,
                        "login": last.get("login", 0),
                    }))
            
            # 先更新缓存，再分发事件，确保 bridge 读到的快照已是最新
            self._last_positions = current_positions

            # 批量分发，减少锁竞争
            if batch_events:
                self._dispatcher.dispatch_batch(batch_events)
        except Exception as e:
            logger.debug("Position polling error: %s", e)
    
    def _poll_quotes(self):
        """轮询行情变化
        
        优化：
        1. 去重：只发送价格有变化的品种
        2. 批量分发：收集所有变化后一次 dispatch_batch，减少锁竞争
        3. 容错：单品种 TickLast 失败不影响其他品种
        
        注意：节流由 _run_quote_loop 的 wait(interval) 控制，此处不再重复检查。
        """
        try:
            symbols = self._watch_symbols
            if not symbols:
                return
            
            if not hasattr(self._api, 'TickLast'):
                return
            
            # 收集价格变化的品种
            changed_ticks = []
            error_count = 0
            
            for symbol in symbols:
                try:
                    tick = self._api.TickLast(symbol)
                    
                    # tick 可能是 False、None 或实际对象
                    if tick and tick is not False:
                        bid = getattr(tick, 'bid', 0.0)
                        ask = getattr(tick, 'ask', 0.0)
                        
                        # 检查价格是否变化
                        last = self._last_ticks.get(symbol)
                        if last is None or last[0] != bid or last[1] != ask:
                            self._last_ticks[symbol] = (bid, ask)
                            changed_ticks.append({
                                "symbol": symbol,
                                "bid": bid,
                                "ask": ask,
                                "time": getattr(tick, 'datetime', 0),
                            })
                except Exception as e:
                    error_count += 1
                    if error_count <= 3:  # 只记前3个错误，避免日志洪水
                        logger.debug("TickLast error for %s: %s", symbol, e)
            
            # 批量分发变化的行情（一次获取锁、一次分发）
            if changed_ticks:
                events = [PumpingEvent.now(EventType.TICK, td) for td in changed_ticks]
                self._dispatcher.dispatch_batch(events)
                
                # 降低日志频率：每30秒打印一次
                now = time.time()
                if int(now) % 30 == 0:
                    logger.debug("Quotes: %d changed / %d total, %d errors, subscribers=%d", 
                                len(changed_ticks), len(symbols), error_count,
                                self._dispatcher.subscriber_count())
                    
        except Exception as e:
            logger.warning("Quote polling error: %s", e)
    
    def set_watch_symbols(self, symbols: List[str]):
        """设置要监控的交易品种"""
        self._watch_symbols = symbols
        logger.debug("Watch symbols updated: %s", symbols)
    
    def _poll_margin_calls(self):
        """监控所有持仓用户的 Margin Level，触发 Margin Call / Stop Out 事件
        
        逻辑：
        1. 获取所有有持仓的用户列表
        2. 批量获取用户账户信息
        3. 检查 MarginLevel 是否低于阈值
        4. 状态变化时触发事件（避免重复通知）
        5. 清理不再有持仓的用户的 margin 状态
        """
        if not self._api:
            return
        
        try:
            # 获取所有有持仓的用户 login
            logins_with_positions = set()
            for pos_data in self._last_positions.values():
                login = pos_data.get('login', 0)
                if login:
                    logins_with_positions.add(login)
            
            # 清理不再有持仓的用户的 margin 状态，防止 dict 无限增长
            stale_logins = [login for login in self._last_margin_status if login not in logins_with_positions]
            for login in stale_logins:
                del self._last_margin_status[login]
            if stale_logins:
                logger.debug("Cleaned up %d stale margin status entries", len(stale_logins))
            
            if not logins_with_positions:
                return
            
            # 批量获取账户信息
            logins_list = list(logins_with_positions)
            
            if hasattr(self._api, 'UserAccountGetByLogins'):
                try:
                    accounts = self._api.UserAccountGetByLogins(logins_list)
                    if accounts:
                        self._check_margin_levels(accounts)
                except Exception as e:
                    logger.debug("UserAccountGetByLogins error: %s", e)
            else:
                # 回退到逐个查询
                for login in logins_list[:100]:  # 限制最多100个，避免过长
                    try:
                        if hasattr(self._api, 'UserAccountGet'):
                            account = self._api.UserAccountGet(login)
                            if account:
                                self._check_margin_levels([account])
                    except Exception as e:
                        logger.debug("UserAccountGet error for %d: %s", login, e)
                        
        except Exception as e:
            logger.debug("Margin call polling error: %s", e)
    
    def _check_margin_levels(self, accounts):
        """检查账户的 Margin Level，触发事件
        
        状态机：
        - normal -> margin_call: 触发 MARGIN_CALL
        - normal/margin_call -> stop_out: 触发 STOP_OUT
        - stop_out/margin_call -> normal: 清除状态（恢复正常）
        """
        for account in accounts:
            login = getattr(account, 'Login', 0)
            if not login:
                continue
            
            margin_level = float(getattr(account, 'MarginLevel', 0.0))
            equity = float(getattr(account, 'Equity', 0.0))
            margin = float(getattr(account, 'Margin', 0.0))
            free_margin = float(getattr(account, 'MarginFree', 0.0))
            
            # 跳过没有持仓的账户（margin=0）
            if margin <= 0:
                # 清除状态
                if login in self._last_margin_status:
                    del self._last_margin_status[login]
                continue

            # 始终更新账户快照缓存（供 WS push 事件携带）
            self._last_account[login] = {
                'login': login,
                'equity': equity,
                'margin': margin,
                'free_margin': free_margin,
                'margin_level': margin_level,
            }
            
            # 确定当前状态
            if margin_level <= self._stop_out_level:
                current_status = 'stop_out'
            elif margin_level <= self._margin_call_level:
                current_status = 'margin_call'
            else:
                current_status = 'normal'
            
            # 获取上次状态
            last_status = self._last_margin_status.get(login, 'normal')
            
            # 状态变化时触发事件
            if current_status != last_status:
                event_data = {
                    'login': login,
                    'margin_level': margin_level,
                    'equity': equity,
                    'margin': margin,
                    'free_margin': free_margin,
                    'last_status': last_status,
                    'current_status': current_status,
                }
                
                if current_status == 'margin_call':
                    logger.warning("MARGIN CALL: login=%d, margin_level=%.2f%% (threshold=%.2f%%)",
                                  login, margin_level, self._margin_call_level)
                    self._dispatcher.dispatch(PumpingEvent.now(
                        EventType.MARGIN_CALL,
                        event_data
                    ))
                elif current_status == 'stop_out':
                    logger.warning("STOP OUT: login=%d, margin_level=%.2f%% (threshold=%.2f%%)",
                                  login, margin_level, self._stop_out_level)
                    self._dispatcher.dispatch(PumpingEvent.now(
                        EventType.STOP_OUT,
                        event_data
                    ))
                elif current_status == 'normal' and last_status != 'normal':
                    logger.info("Margin recovered: login=%d, margin_level=%.2f%%", login, margin_level)
                
                # 更新状态
                self._last_margin_status[login] = current_status


class PumpingEventCallback:
    """Pumping 事件回调处理器
    
    如果 MT5Manager 支持回调模式，可以使用这个类
    """
    
    def __init__(self, dispatcher: EventDispatcher):
        self._dispatcher = dispatcher
    
    def on_user_add(self, user: dict):
        self._dispatcher.dispatch(PumpingEvent.now(EventType.USER_ADD, user))
    
    def on_user_update(self, user: dict):
        self._dispatcher.dispatch(PumpingEvent.now(EventType.USER_UPDATE, user))
    
    def on_user_delete(self, login: int):
        self._dispatcher.dispatch(PumpingEvent.now(
            EventType.USER_DELETE, 
            {"login": login}
        ))
    
    def on_order_add(self, order: dict):
        self._dispatcher.dispatch(PumpingEvent.now(EventType.ORDER_ADD, order))
    
    def on_order_update(self, order: dict):
        self._dispatcher.dispatch(PumpingEvent.now(EventType.ORDER_UPDATE, order))
    
    def on_order_delete(self, order_id: int):
        order = self._last_orders.pop(order_id, None)
        login = order.get('login', 0) if order else 0
        self._dispatcher.dispatch(PumpingEvent.now(
            EventType.ORDER_DELETE,
            {"order_id": order_id, "login": login}
        ))
    
    def on_position_add(self, position: dict):
        self._dispatcher.dispatch(PumpingEvent.now(EventType.POSITION_ADD, position))
    
    def on_position_update(self, position: dict):
        self._dispatcher.dispatch(PumpingEvent.now(EventType.POSITION_UPDATE, position))
    
    def on_position_delete(self, position_id: int):
        pos = self._last_positions.pop(position_id, None)
        login = pos.get('login', 0) if pos else 0
        self._dispatcher.dispatch(PumpingEvent.now(
            EventType.POSITION_DELETE,
            {"position_id": position_id, "login": login}
        ))
    
    def on_deal(self, deal: dict):
        self._dispatcher.dispatch(PumpingEvent.now(EventType.DEAL_ADD, deal))
    
    def on_tick(self, symbol: str, bid: float, ask: float, time: int):
        self._dispatcher.dispatch(PumpingEvent.now(
            EventType.TICK,
            {"symbol": symbol, "bid": bid, "ask": ask, "time": time}
        ))
    
    def on_tick_stat(self, stat: dict):
        """处理 tick 统计数据"""
        self._dispatcher.dispatch(PumpingEvent.now(
            EventType.TICK_STAT,
            stat
        ))


class TickSink:
    """MT5 Tick 回调 Sink
    
    实现 IMTTickSink 接口，用于接收实时 tick 推送。
    
    ⚠️ 警告: 事件回调在网络线程中调用，禁止在回调中调用发送命令到服务器的方法！
    回调中只应做轻量级操作（如放入队列），不要阻塞或调用 API。
    
    优化：
    - 按品种去重：同品种在 flush 间隔内只保留最新 tick
    - 定时批量 flush：减少 dispatch 次数和 GIL 争抢
    - 回调路径极轻量：只写 dict，不获取锁
    
    使用方法:
        sink = TickSink(dispatcher)
        manager.TickSubscribe(sink)
        # ... 连接并接收数据 ...
        manager.TickUnsubscribe(sink)
    """
    
    # 批量 flush 间隔（秒）- 每 50ms flush 一次，降低 tick 延迟
    FLUSH_INTERVAL = 0.05
    
    def __init__(self, dispatcher: EventDispatcher):
        self._dispatcher = dispatcher
        # 按品种去重的 tick 缓冲：symbol -> tick_data dict
        # 同品种只保留最新的 tick，极大减少事件量
        self._tick_buffer: Dict[str, dict] = {}
        self._buffer_lock = threading.Lock()
        # 按品种去重的 tick_stat 缓冲：symbol -> stat_data dict
        self._stat_buffer: Dict[str, dict] = {}
        self._stat_lock = threading.Lock()
        self._last_flush = time.time()
        
        # 启动 flush 线程
        self._running = True
        self._flush_thread = threading.Thread(
            target=self._flush_loop, daemon=True, name="TickFlush"
        )
        self._flush_thread.start()
        logger.info("TickSink created with batch flush, interval=%.1fs", self.FLUSH_INTERVAL)
    
    def stop(self):
        """停止 flush 线程"""
        self._running = False
    
    def _flush_loop(self):
        """定时 flush tick 缓冲"""
        while self._running:
            time.sleep(self.FLUSH_INTERVAL)
            try:
                self._flush()
            except Exception as e:
                logger.warning("TickSink flush error: %s", e)
    
    def _flush(self):
        """将缓冲的 tick 和 tick_stat 批量分发"""
        # flush tick 缓冲
        if self._tick_buffer:
            with self._buffer_lock:
                ticks = list(self._tick_buffer.values())
                self._tick_buffer.clear()
            if ticks:
                events = [PumpingEvent.now(EventType.TICK, td) for td in ticks]
                self._dispatcher.dispatch_batch(events)
        
        # flush tick_stat 缓冲
        if self._stat_buffer:
            with self._stat_lock:
                stats = list(self._stat_buffer.values())
                self._stat_buffer.clear()
            if stats:
                events = [PumpingEvent.now(EventType.TICK_STAT, sd) for sd in stats]
                self._dispatcher.dispatch_batch(events)
    
    def OnTick(self, symbol: str, tick):
        """收到 tick 数据回调
        
        Args:
            symbol: 品种名称
            tick: MTTickShort 对象 (bid, ask, datetime, volume, flags)
            
        注意：回调在网络线程中调用，必须尽快返回，不能阻塞！
        """
        try:
            # 按品种去重：只保留最新 tick，极大减少事件量
            tick_data = {
                "symbol": symbol,
                "bid": float(getattr(tick, 'bid', 0.0)),
                "ask": float(getattr(tick, 'ask', 0.0)),
                "time": int(getattr(tick, 'datetime', 0)),
                "volume": int(getattr(tick, 'volume', 0)),
            }
            with self._buffer_lock:
                self._tick_buffer[symbol] = tick_data
        except Exception as e:
            logger.warning("OnTick error: %s", e)
    
    def OnTickStat(self, stat):
        """收到 tick 统计数据回调
        
        Args:
            stat: MTTickStat 对象，包含日内高低价等统计
            
        按品种去重缓冲，由 flush 线程批量分发，避免高频 dispatch 导致 GIL 争抢。
        """
        try:
            symbol = str(getattr(stat, 'symbol', ''))
            stat_data = {
                "symbol": symbol,
                "datetime": int(getattr(stat, 'datetime', 0)),
                "bid_high": float(getattr(stat, 'bid_high', 0.0)),
                "bid_low": float(getattr(stat, 'bid_low', 0.0)),
                "ask_high": float(getattr(stat, 'ask_high', 0.0)),
                "ask_low": float(getattr(stat, 'ask_low', 0.0)),
                "last_high": float(getattr(stat, 'last_high', 0.0)),
                "last_low": float(getattr(stat, 'last_low', 0.0)),
                "price_open": float(getattr(stat, 'price_open', 0.0)),
                "price_close": float(getattr(stat, 'price_close', 0.0)),
                "trade_deals": int(getattr(stat, 'trade_deals', 0)),
                "trade_buy_volume": int(getattr(stat, 'trade_buy_volume', 0)),
                "trade_sell_volume": int(getattr(stat, 'trade_sell_volume', 0)),
            }
            with self._stat_lock:
                self._stat_buffer[symbol] = stat_data
        except Exception as e:
            logger.warning("OnTickStat error: %s", e)


class UserSink:
    """MT5 用户回调 Sink
    
    实现 IMTUserSink 接口，用于接收用户变更推送。
    
    ⚠️ 警告: 事件回调在网络线程中调用，禁止在回调中调用发送命令到服务器的方法！
    回调中只应做轻量级操作（如放入队列），不要阻塞或调用 API。
    
    使用方法:
        sink = UserSink(dispatcher)
        manager.UserSubscribe(sink)
        # ... 连接并接收数据 ...
        manager.UserUnsubscribe(sink)
    """
    
    def __init__(self, dispatcher: EventDispatcher):
        self._dispatcher = dispatcher
    
    def OnUserAdd(self, user):
        """用户新增回调
        
        Args:
            user: MTUser 对象
        """
        try:
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.USER_ADD,
                _user_to_dict(user)
            ))
        except Exception as e:
            logger.warning("OnUserAdd error: %s", e)
    
    def OnUserUpdate(self, user):
        """用户更新回调
        
        Args:
            user: MTUser 对象
        """
        try:
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.USER_UPDATE,
                _user_to_dict(user)
            ))
        except Exception as e:
            logger.warning("OnUserUpdate error: %s", e)
    
    def OnUserDelete(self, user):
        """用户删除回调
        
        Args:
            user: MTUser 对象
        """
        try:
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.USER_DELETE,
                {"login": int(getattr(user, 'Login', 0))}
            ))
        except Exception as e:
            logger.warning("OnUserDelete error: %s", e)
    
    def OnUserClean(self, login: int):
        """用户清理回调（所有用户被清除时调用）
        
        Args:
            login: 用户登录号 (0 表示所有用户)
        """
        try:
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.USER_DELETE,
                {"login": login, "clean": True}
            ))
        except Exception as e:
            logger.warning("OnUserClean error: %s", e)


class OrderSink:
    """MT5 订单回调 Sink
    
    实现 IMTOrderSink 接口，用于接收订单变更推送。
    
    ⚠️ 警告: 事件回调在网络线程中调用，禁止在回调中调用发送命令到服务器的方法！
    回调中只应做轻量级操作（如放入队列），不要阻塞或调用 API。
    
    使用方法:
        sink = OrderSink(dispatcher)
        manager.OrderSubscribe(sink)
        # ... 连接并接收数据 ...
        manager.OrderUnsubscribe(sink)
    """
    
    def __init__(self, dispatcher: EventDispatcher):
        self._dispatcher = dispatcher
        logger.info("OrderSink created")
    
    def OnOrderAdd(self, order):
        """订单新增回调
        
        Args:
            order: MTOrder 对象
        """
        try:
            order_data = _order_to_dict(order)
            logger.debug("OnOrderAdd callback: order=%s, login=%s", 
                       order_data.get('order'), order_data.get('login'))
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.ORDER_ADD,
                order_data
            ))
        except Exception as e:
            logger.error("OnOrderAdd error: %s", e, exc_info=True)
    
    def OnOrderUpdate(self, order):
        """订单更新回调
        
        Args:
            order: MTOrder 对象
        """
        try:
            order_data = _order_to_dict(order)
            logger.debug("OnOrderUpdate callback: order=%s, login=%s", 
                       order_data.get('order'), order_data.get('login'))
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.ORDER_UPDATE,
                order_data
            ))
        except Exception as e:
            logger.error("OnOrderUpdate error: %s", e, exc_info=True)
    
    def OnOrderDelete(self, order):
        """订单删除回调
        
        Args:
            order: MTOrder 对象
        """
        try:
            order_data = _order_to_dict(order)
            logger.debug("OnOrderDelete callback: order=%s, login=%s", order_data.get('order_id'), order_data.get('login'))
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.ORDER_DELETE,
                order_data
            ))
        except Exception as e:
            logger.warning("OnOrderDelete error: %s", e)


class PositionSink:
    """MT5 持仓回调 Sink
    
    实现 IMTPositionSink 接口，用于接收持仓变更推送。
    
    ⚠️ 警告: 事件回调在网络线程中调用，禁止在回调中调用发送命令到服务器的方法！
    回调中只应做轻量级操作（如放入队列），不要阻塞或调用 API。
    
    使用方法:
        sink = PositionSink(dispatcher)
        manager.PositionSubscribe(sink)
        # ... 连接并接收数据 ...
        manager.PositionUnsubscribe(sink)
    """
    
    def __init__(self, dispatcher: EventDispatcher):
        self._dispatcher = dispatcher
    
    def OnPositionAdd(self, position):
        """持仓新增回调（开仓）
        
        Args:
            position: MTPosition 对象
        """
        try:
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.POSITION_ADD,
                _position_to_dict(position)
            ))
        except Exception as e:
            logger.warning("OnPositionAdd error: %s", e)
    
    def OnPositionUpdate(self, position):
        """持仓更新回调（加仓/减仓/修改止盈止损等）
        
        Args:
            position: MTPosition 对象
        """
        try:
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.POSITION_UPDATE,
                _position_to_dict(position)
            ))
        except Exception as e:
            logger.warning("OnPositionUpdate error: %s", e)
    
    def OnPositionDelete(self, position):
        """持仓删除回调（平仓）
        
        Args:
            position: MTPosition 对象
        """
        try:
            pos_data = _position_to_dict(position)
            logger.debug("OnPositionDelete callback: position_id=%s, login=%s", pos_data.get('position_id'), pos_data.get('login'))
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.POSITION_DELETE,
                pos_data
            ))
        except Exception as e:
            logger.warning("OnPositionDelete error: %s", e)


class DealSink:
    """MT5 成交回调 Sink
    
    实现 IMTDealSink 接口，用于接收成交推送。
    
    ⚠️ 警告: 事件回调在网络线程中调用，禁止在回调中调用发送命令到服务器的方法！
    回调中只应做轻量级操作（如放入队列），不要阻塞或调用 API。
    
    使用方法:
        sink = DealSink(dispatcher)
        manager.DealSubscribe(sink)
        # ... 连接并接收数据 ...
        manager.DealUnsubscribe(sink)
    """
    
    def __init__(self, dispatcher: EventDispatcher):
        self._dispatcher = dispatcher
    
    def OnDealAdd(self, deal):
        """成交新增回调
        
        Args:
            deal: MTDeal 对象
        """
        try:
            self._dispatcher.dispatch(PumpingEvent.now(
                EventType.DEAL_ADD,
                _deal_to_dict(deal)
            ))
        except Exception as e:
            logger.warning("OnDealAdd error: %s", e)


# ============ 辅助函数：对象转字典 ============

def _user_to_dict(user) -> dict:
    """将 MTUser 对象转换为字典"""
    return {
        "login": int(getattr(user, 'Login', 0)),
        "group": str(getattr(user, 'Group', '')),
        "name": str(getattr(user, 'Name', '')),
        "email": str(getattr(user, 'Email', '')),
        "balance": float(getattr(user, 'Balance', 0.0)),
        "credit": float(getattr(user, 'Credit', 0.0)),
        "leverage": int(getattr(user, 'Leverage', 0)),
        "rights": int(getattr(user, 'Rights', 0)),
        "registration": int(getattr(user, 'Registration', 0)),
        "last_access": int(getattr(user, 'LastAccess', 0)),
    }


def _order_to_dict(order) -> dict:
    """将 MTOrder 对象转换为字典"""
    time_setup = int(getattr(order, 'TimeSetup', 0))
    time_done = int(getattr(order, 'TimeDone', 0))
    return {
        "order_id": int(getattr(order, 'Order', 0)),
        "login": int(getattr(order, 'Login', 0)),
        "symbol": str(getattr(order, 'Symbol', '')),
        "type": int(getattr(order, 'Type', 0)),
        "type_fill": int(getattr(order, 'TypeFill', 0)),
        "type_time": int(getattr(order, 'TypeTime', 0)),
        "volume_initial": float(getattr(order, 'VolumeInitial', 0)) / 10000.0,
        "volume_current": float(getattr(order, 'VolumeCurrent', 0)) / 10000.0,
        "price_order": float(getattr(order, 'PriceOrder', 0.0)),
        "price_trigger": float(getattr(order, 'PriceTrigger', 0.0)),
        "price_current": float(getattr(order, 'PriceCurrent', 0.0)),
        "price_sl": float(getattr(order, 'PriceSL', 0.0)),
        "price_tp": float(getattr(order, 'PriceTP', 0.0)),
        "state": int(getattr(order, 'State', 0)),
        "time_setup": time_setup,
        "time_setup_msc": int(getattr(order, 'TimeSetupMsc', time_setup * 1000)),
        "time_expiration": int(getattr(order, 'TimeExpiration', 0)),
        "time_done": time_done,
        "time_done_msc": int(getattr(order, 'TimeDoneMsc', time_done * 1000)),
        "comment": str(getattr(order, 'Comment', '')),
        "position_id": int(getattr(order, 'PositionID', 0)),
        "position_by_id": int(getattr(order, 'PositionByID', 0)),
    }


def _position_to_dict(position) -> dict:
    """将 MTPosition 对象转换为字典"""
    time_create = int(getattr(position, 'TimeCreate', 0))
    time_update = int(getattr(position, 'TimeUpdate', 0))
    return {
        "position_id": int(getattr(position, 'Position', 0)),
        "login": int(getattr(position, 'Login', 0)),
        "symbol": str(getattr(position, 'Symbol', '')),
        "action": int(getattr(position, 'Action', 0)),
        "volume": float(getattr(position, 'Volume', 0)) / 10000.0,
        "price_open": float(getattr(position, 'PriceOpen', 0.0)),
        "price_current": float(getattr(position, 'PriceCurrent', 0.0)),
        "price_sl": float(getattr(position, 'PriceSL', 0.0)),
        "price_tp": float(getattr(position, 'PriceTP', 0.0)),
        "profit": float(getattr(position, 'Profit', 0.0)),
        "swap": float(getattr(position, 'Storage', 0.0)),
        "time_create": time_create,
        "time_create_msc": int(getattr(position, 'TimeCreateMsc', time_create * 1000)),
        "time_update": time_update,
        "time_update_msc": int(getattr(position, 'TimeUpdateMsc', time_update * 1000)),
        "digits": int(getattr(position, 'Digits', 0)),
        "digits_currency": int(getattr(position, 'DigitsCurrency', 0)),
        "reason": int(getattr(position, 'Reason', 0)),
        "comment": str(getattr(position, 'Comment', '')),
    }


def _deal_to_dict(deal) -> dict:
    """将 MTDeal 对象转换为字典"""
    time_sec = int(getattr(deal, 'Time', 0))
    return {
        "deal_id": int(getattr(deal, 'Deal', 0)),
        "order_id": int(getattr(deal, 'Order', 0)),
        "login": int(getattr(deal, 'Login', 0)),
        "symbol": str(getattr(deal, 'Symbol', '')),
        "action": int(getattr(deal, 'Action', 0)),
        "entry": int(getattr(deal, 'Entry', 0)),
        "volume": float(getattr(deal, 'Volume', 0)) / 10000.0,
        "price": float(getattr(deal, 'Price', 0.0)),
        "profit": float(getattr(deal, 'Profit', 0.0)),
        "swap": float(getattr(deal, 'Storage', 0.0)),
        "commission": float(getattr(deal, 'Commission', 0.0)),
        "fee": float(getattr(deal, 'Fee', 0.0)),
        "time": time_sec,
        "time_msc": int(getattr(deal, 'TimeMsc', time_sec * 1000)),
        "position_id": int(getattr(deal, 'PositionID', 0)),
        "reason": int(getattr(deal, 'Reason', 0)),
        "comment": str(getattr(deal, 'Comment', '')),
    }
