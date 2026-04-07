"""MT4 Pumping 模式实时推送

MT4 Pumping 模式: 服务器主动推送数据变更到客户端.
调用 PumpingSwitchEx 后, DLL 会通过回调函数通知:
  - PUMP_UPDATE_USERS    用户账户变更
  - PUMP_UPDATE_TRADES   订单变更 (开仓/平仓/修改)
  - PUMP_UPDATE_BIDASK   报价更新
  - PUMP_UPDATE_MARGINCALL  保证金预警
  - PUMP_UPDATE_GROUPS   组配置变更
  - PUMP_UPDATE_SYMBOLS  品种配置变更
  - PUMP_UPDATE_REQUESTS Dealer 请求
  - PUMP_UPDATE_ACTIVATION 止损/止盈/挂单触发
  - PUMP_START_PUMPING / PUMP_STOP_PUMPING 状态变更

实现方式:
  - PumpingSwitchEx 注册 C 回调函数 (ctypes CFUNCTYPE)
  - 回调将事件投递到内部 queue.Queue
  - 订阅者通过 subscribe() 获取事件迭代器

环境变量:
  MT4_PUMPING_ENABLED:  是否启用 (默认 false)
  MT4_PUMPING_QUEUE:    每订阅者队列大小 (默认 1000)
  MT4_PUMPING_RECONNECT: 重连间隔秒 (默认 5)
"""
import ctypes
import logging
import os
import queue
import threading
import time
import uuid
from dataclasses import dataclass, field, asdict
from enum import Enum
from typing import Any, Callable, Dict, Iterator, List, Optional, Set

from mt4_types import (
    UserRecord, TradeRecord, ConSymbol, ConGroup, MarginLevel, RequestInfo,
    PUMP_START_PUMPING, PUMP_UPDATE_SYMBOLS, PUMP_UPDATE_GROUPS,
    PUMP_UPDATE_USERS, PUMP_UPDATE_ONLINE, PUMP_UPDATE_BIDASK,
    PUMP_UPDATE_TRADES, PUMP_UPDATE_REQUESTS, PUMP_UPDATE_ACTIVATION,
    PUMP_UPDATE_MARGINCALL, PUMP_STOP_PUMPING,
    TRANS_ADD, TRANS_DELETE, TRANS_UPDATE,
    MARGINLEVEL_MARGINCALL, MARGINLEVEL_STOPOUT,
    decode_bytes,
)

logger = logging.getLogger(__name__)

DEFAULT_QUEUE_SIZE = int(os.getenv("MT4_PUMPING_QUEUE", "1000"))


class EventType(str, Enum):
    """Pumping 事件类型"""
    # 用户
    USER_ADD    = "user.add"
    USER_UPDATE = "user.update"
    USER_DELETE = "user.delete"
    # 订单
    TRADE_ADD    = "trade.add"
    TRADE_UPDATE = "trade.update"
    TRADE_DELETE = "trade.delete"
    # 报价
    QUOTE = "quote"
    # 保证金
    MARGIN_CALL = "margin.call"
    STOP_OUT    = "margin.stopout"
    # 系统
    PUMP_START  = "pump.start"
    PUMP_STOP   = "pump.stop"
    # Dealer 请求
    DEALER_REQUEST = "dealer.request"


# PUMP code → 事件分类
_PUMP_CODE_NAMES = {
    PUMP_START_PUMPING:  "PUMP_START",
    PUMP_UPDATE_SYMBOLS: "UPDATE_SYMBOLS",
    PUMP_UPDATE_GROUPS:  "UPDATE_GROUPS",
    PUMP_UPDATE_USERS:   "UPDATE_USERS",
    PUMP_UPDATE_ONLINE:  "UPDATE_ONLINE",
    PUMP_UPDATE_BIDASK:  "UPDATE_BIDASK",
    PUMP_UPDATE_TRADES:  "UPDATE_TRADES",
    PUMP_UPDATE_REQUESTS:"UPDATE_REQUESTS",
    PUMP_UPDATE_ACTIVATION: "UPDATE_ACTIVATION",
    PUMP_UPDATE_MARGINCALL: "UPDATE_MARGINCALL",
    PUMP_STOP_PUMPING:   "PUMP_STOP",
}


@dataclass
class PumpEvent:
    """单个 Pumping 事件"""
    event_type: str
    trans_type: int       # TRANS_ADD / TRANS_DELETE / TRANS_UPDATE
    timestamp: int        # unix
    data: Any = None      # UserRecord / TradeRecord / MarginLevel / etc
    raw_code: int = 0

    def to_dict(self) -> dict:
        return {
            "event_type": self.event_type,
            "trans_type": self.trans_type,
            "timestamp":  self.timestamp,
            "raw_code":   self.raw_code,
        }


# ==================== Pumping 管理器 ====================

class PumpingManager:
    """MT4 Pumping 模式管理器
    
    生命周期:
        pm = PumpingManager(pool)
        pm.start()
        ...
        pm.stop()
    
    订阅:
        for event in pm.subscribe(["trade.add", "trade.update"]):
            process(event)
    """

    def __init__(self, pool, reconnect_interval: float = 5.0):
        self._pool = pool              # MT4ConnectionPool
        self._reconnect_interval = reconnect_interval
        self._started = False
        self._stopped = False

        # 专用 Pumping 连接 (不走连接池, 独立持有)
        self._conn_wrapper = None

        # 订阅者: {sub_id: queue.Queue}
        self._subscribers: Dict[str, queue.Queue] = {}
        self._sub_lock = threading.Lock()

        # 持有 ctypes 回调引用防止 GC
        self._callback_ref = None

        self._thread: Optional[threading.Thread] = None

    def start(self):
        if self._started:
            return
        self._started = True
        self._thread = threading.Thread(
            target=self._run_loop, daemon=True, name="mt4-pumping"
        )
        self._thread.start()
        logger.info("PumpingManager started")

    def stop(self):
        self._stopped = True
        if self._conn_wrapper:
            try:
                self._conn_wrapper.conn.disconnect()
                self._conn_wrapper.conn.release()
            except Exception:
                pass
        logger.info("PumpingManager stopped")

    def subscribe(
        self,
        event_types: Optional[List[str]] = None,
        queue_size: int = DEFAULT_QUEUE_SIZE,
    ) -> Iterator[PumpEvent]:
        """订阅 Pumping 事件, 返回事件迭代器"""
        sub_id = str(uuid.uuid4())
        q: queue.Queue = queue.Queue(maxsize=queue_size)
        filter_types: Optional[Set[str]] = set(event_types) if event_types else None

        with self._sub_lock:
            self._subscribers[sub_id] = q

        logger.debug("New subscriber: %s filter=%s", sub_id[:8], filter_types)
        try:
            while not self._stopped:
                try:
                    event: PumpEvent = q.get(timeout=1.0)
                    if filter_types is None or event.event_type in filter_types:
                        yield event
                except queue.Empty:
                    continue
        finally:
            with self._sub_lock:
                self._subscribers.pop(sub_id, None)
            logger.debug("Subscriber removed: %s", sub_id[:8])

    def _dispatch(self, event: PumpEvent):
        """分发事件给所有订阅者"""
        with self._sub_lock:
            subs = list(self._subscribers.values())
        for q in subs:
            try:
                q.put_nowait(event)
            except queue.Full:
                logger.warning("Subscriber queue full, dropping event: %s", event.event_type)

    def _run_loop(self):
        """主循环: 建立 Pumping 连接, 失败则重连"""
        while not self._stopped:
            try:
                self._setup_pumping()
                # 阻塞直到连接断开
                while not self._stopped:
                    time.sleep(1.0)
                    if not self._conn_wrapper:
                        break
                    try:
                        if not self._conn_wrapper.conn.is_connected():
                            logger.warning("Pumping connection lost, reconnecting...")
                            break
                    except Exception:
                        break
            except Exception as e:
                logger.error("Pumping error: %s", e, exc_info=True)
            finally:
                if self._conn_wrapper:
                    try:
                        self._conn_wrapper.conn.release()
                    except Exception:
                        pass
                    self._conn_wrapper = None

            if not self._stopped:
                logger.info("Reconnecting pumping in %.0fs...", self._reconnect_interval)
                time.sleep(self._reconnect_interval)

    def _setup_pumping(self):
        """创建专用连接并启动 Pumping 模式"""
        from mt4_manager import MT4ManagerConnection
        from mt4_types import RET_OK
        from connection_pool import ConnectionWrapper

        conn = MT4ManagerConnection()
        conn.create()

        if self._pool.working_dir:
            conn.working_directory(self._pool.working_dir)

        ret = conn.connect(self._pool.server_addr)
        if ret != RET_OK:
            conn.release()
            raise ConnectionError(f"Pumping connect failed: code={ret}")

        ret = conn.login(self._pool.login, self._pool.password)
        if ret != RET_OK:
            conn.disconnect()
            conn.release()
            raise ConnectionError(f"Pumping login failed: code={ret}")

        self._conn_wrapper = ConnectionWrapper(conn, "pumping")
        logger.info("Pumping connection established")

        # 创建 C 回调函数 (extended pumping)
        # 签名: void CALLBACK cb(int code, int type, void* data, void* param)
        if ctypes.sizeof(ctypes.c_void_p) == 8:
            # 64-bit: CFUNCTYPE (不使用 __stdcall)
            CallbackType = ctypes.CFUNCTYPE(None, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
        else:
            # 32-bit: WINFUNCTYPE (__stdcall)
            import platform
            if platform.system() == 'Windows':
                CallbackType = ctypes.WINFUNCTYPE(None, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
            else:
                CallbackType = ctypes.CFUNCTYPE(None, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)

        self._callback_ref = CallbackType(self._pumping_callback)

        ret = conn.pumping_switch_ex(self._callback_ref)
        if ret != RET_OK:
            conn.disconnect()
            conn.release()
            self._conn_wrapper = None
            raise RuntimeError(f"PumpingSwitchEx failed: code={ret}")

        logger.info("Pumping mode activated (extended)")

    def _pumping_callback(self, code: int, trans_type: int, data_ptr, param):
        """Extended Pumping 回调 (由 DLL 调用)"""
        try:
            ts = int(time.time())
            code_name = _PUMP_CODE_NAMES.get(code, f"code_{code}")

            if code == PUMP_START_PUMPING:
                self._dispatch(PumpEvent(EventType.PUMP_START, TRANS_ADD, ts, raw_code=code))
                logger.info("Pumping started")
                return

            if code == PUMP_STOP_PUMPING:
                self._dispatch(PumpEvent(EventType.PUMP_STOP, TRANS_ADD, ts, raw_code=code))
                logger.warning("Pumping stopped by server")
                return

            if not data_ptr:
                return

            if code == PUMP_UPDATE_USERS:
                record = ctypes.cast(data_ptr, ctypes.POINTER(UserRecord)).contents
                etype = {TRANS_ADD: EventType.USER_ADD, TRANS_DELETE: EventType.USER_DELETE}.get(
                    trans_type, EventType.USER_UPDATE)
                self._dispatch(PumpEvent(etype, trans_type, ts, data=record, raw_code=code))

            elif code == PUMP_UPDATE_TRADES:
                record = ctypes.cast(data_ptr, ctypes.POINTER(TradeRecord)).contents
                # close_time != 0 且 trans_type == DELETE → 平仓完成
                if trans_type == TRANS_DELETE:
                    etype = EventType.TRADE_DELETE
                elif trans_type == TRANS_ADD:
                    etype = EventType.TRADE_ADD
                else:
                    etype = EventType.TRADE_UPDATE
                self._dispatch(PumpEvent(etype, trans_type, ts, data=record, raw_code=code))

            elif code == PUMP_UPDATE_BIDASK:
                # 报价更新: data 是 TickInfo
                symbol_ptr = ctypes.cast(data_ptr, ctypes.c_char_p)
                self._dispatch(PumpEvent(EventType.QUOTE, TRANS_UPDATE, ts, data=data_ptr, raw_code=code))

            elif code == PUMP_UPDATE_MARGINCALL:
                level = ctypes.cast(data_ptr, ctypes.POINTER(MarginLevel)).contents
                etype = EventType.STOP_OUT if level.level_type == MARGINLEVEL_STOPOUT else EventType.MARGIN_CALL
                self._dispatch(PumpEvent(etype, trans_type, ts, data=level, raw_code=code))

            elif code == PUMP_UPDATE_REQUESTS:
                req = ctypes.cast(data_ptr, ctypes.POINTER(RequestInfo)).contents
                self._dispatch(PumpEvent(EventType.DEALER_REQUEST, trans_type, ts, data=req, raw_code=code))

        except Exception as e:
            logger.error("Pumping callback error (code=%d): %s", code, e, exc_info=True)
