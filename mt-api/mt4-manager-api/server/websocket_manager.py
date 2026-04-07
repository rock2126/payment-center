"""MT4 WebSocket 推送管理器

将 MT4 Pumping 事件实时推送给 WebSocket 客户端。
支持按主题 (topic) 订阅；可选 Token 鉴权；兼容浏览器 / Go / Node 等客户端。

客户端协议 (JSON):
  连接: ws://host:8764?auth=<token>   (token 可选)
  订阅: {"action":"subscribe","topics":["trade.add","quote"],"login":5001}
  取消: {"action":"unsubscribe","topics":["quote"]}
  心跳: {"action":"ping"}  →  {"type":"pong","timestamp":...}

服务端推送:
  {"type":"notification","topic":"trade.add","data":{...},"timestamp":...}
  {"type":"welcome","message":"...","timestamp":...}

主题列表 (与 pumping.EventType 一致):
  trade.add / trade.update / trade.delete
  user.add  / user.update  / user.delete
  quote
  margin.call / margin.stopout
  pump.start  / pump.stop
  dealer.request
  kline   (由 KlineStreamer 独立推送)

环境变量:
  MT4_WS_ENABLED:   true/false (默认 false)
  MT4_WS_HOST:      监听地址 (默认 0.0.0.0)
  MT4_WS_PORT:      端口 (默认 8764)
  MT4_WS_AUTH_TOKEN: 鉴权 token (默认空=无鉴权)
"""
import asyncio
import json
import logging
import os
import threading
from collections import defaultdict
from datetime import datetime
from typing import Any, Dict, Optional, Set

logger = logging.getLogger(__name__)

try:
    import websockets
    from websockets.asyncio.server import ServerConnection
    _WS_AVAILABLE = True
except ImportError:
    _WS_AVAILABLE = False
    logger.warning("websockets not installed — WebSocket push disabled. "
                   "Install with: pip install websockets>=13.0")


class WebSocketManager:
    """MT4 WebSocket 推送管理器

    生命周期::

        ws = WebSocketManager(port=8764, auth_token="secret")
        ws.start()
        ws.start_pump_bridge(pumping_manager)   # 接入 Pumping 事件流
        ...
        ws.stop()

    主动推送 (直接调用)::

        ws.broadcast("kline", {"symbol":"EURUSD","tf":60,"close":1.0800,...})
    """

    def __init__(
        self,
        host: str = "0.0.0.0",
        port: int = 8764,
        auth_token: str = "",
    ):
        if not _WS_AVAILABLE:
            raise RuntimeError(
                "websockets library not installed. "
                "Run: pip install 'websockets>=13.0'"
            )
        self.host = host
        self.port = port
        self.auth_token = auth_token

        # 连接表: websocket → {"login": int, "topics": set}
        self._conns: Dict["ServerConnection", Dict[str, Any]] = {}
        self._conns_lock = threading.Lock()

        # 主题 → 订阅者集合
        self._subs: Dict[str, Set["ServerConnection"]] = defaultdict(set)

        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._stop_event: Optional[asyncio.Event] = None
        self._thread: Optional[threading.Thread] = None
        self._pump_bridge_thread: Optional[threading.Thread] = None
        self._ready = threading.Event()

        # 统计
        self._sent = 0
        self._errors = 0
        self._started_at = datetime.now()

    # ------------------------------------------------------------------
    # 公开接口
    # ------------------------------------------------------------------

    def start(self) -> None:
        """启动 WebSocket 服务（独立线程）"""
        if self._thread and self._thread.is_alive():
            logger.warning("WebSocket server already running")
            return
        self._thread = threading.Thread(
            target=self._run, daemon=True, name="mt4-ws-server"
        )
        self._thread.start()
        logger.info("MT4 WebSocket server starting on %s:%d", self.host, self.port)

    def stop(self) -> None:
        """停止 WebSocket 服务"""
        if self._loop and self._stop_event and self._loop.is_running():
            self._loop.call_soon_threadsafe(self._stop_event.set)
            if self._thread:
                self._thread.join(timeout=5)
        logger.info("MT4 WebSocket server stopped")

    def broadcast(
        self,
        topic: str,
        data: Dict[str, Any],
        login: Optional[int] = None,
    ) -> None:
        """广播消息给订阅了 topic 的客户端

        Args:
            topic: 主题名称，如 "trade.add"、"quote"
            data:  消息内容
            login: 若非 None，只推送给订阅了该 login 的客户端
        """
        if not self._ready.is_set():
            return
        if not self._loop or not self._loop.is_running():
            return
        asyncio.run_coroutine_threadsafe(
            self._do_broadcast(topic, data, login),
            self._loop,
        )

    def start_pump_bridge(self, pumping_manager) -> None:
        """将 PumpingManager 的事件流桥接到 WebSocket

        在 start() 之后调用。
        """
        if self._pump_bridge_thread and self._pump_bridge_thread.is_alive():
            logger.warning("Pump bridge already running")
            return
        self._pump_bridge_thread = threading.Thread(
            target=self._bridge_loop,
            args=(pumping_manager,),
            daemon=True,
            name="mt4-ws-bridge",
        )
        self._pump_bridge_thread.start()
        logger.info("WebSocket pump bridge started")

    def get_stats(self) -> Dict[str, Any]:
        uptime = (datetime.now() - self._started_at).total_seconds()
        with self._conns_lock:
            return {
                "active_connections": len(self._conns),
                "topic_subscriptions": {
                    t: len(s) for t, s in self._subs.items() if s
                },
                "messages_sent": self._sent,
                "errors": self._errors,
                "uptime_seconds": round(uptime, 1),
            }

    # ------------------------------------------------------------------
    # 内部：服务器运行
    # ------------------------------------------------------------------

    def _run(self) -> None:
        try:
            asyncio.run(self._serve())
        except Exception as e:
            logger.error("WebSocket server crashed: %s", e, exc_info=True)
        finally:
            self._ready.clear()
            self._loop = None

    async def _serve(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._stop_event = asyncio.Event()

        async with websockets.serve(
            self._handle_client,
            self.host,
            self.port,
            ping_interval=30,
            ping_timeout=10,
        ):
            self._loop.call_soon(self._ready.set)
            logger.info("MT4 WebSocket listening on ws://%s:%d", self.host, self.port)
            await self._stop_event.wait()

    # ------------------------------------------------------------------
    # 内部：客户端处理
    # ------------------------------------------------------------------

    async def _handle_client(self, ws: "ServerConnection") -> None:
        addr = ws.remote_address
        path = ws.request.path

        # 鉴权
        if self.auth_token:
            from urllib.parse import parse_qs, urlparse
            token = parse_qs(urlparse(path).query).get("auth", [None])[0]
            if token != self.auth_token:
                logger.warning("WS auth failed from %s", addr)
                await ws.close(code=4401, reason="Unauthorized")
                return

        logger.info("WS connected: %s", addr)
        with self._conns_lock:
            self._conns[ws] = {"login": 0, "topics": set()}

        try:
            await ws.send(json.dumps({
                "type": "welcome",
                "message": "Connected to MT4 WebSocket Server",
                "timestamp": _ts(),
            }))
            async for msg in ws:
                await self._on_message(ws, msg)
        except websockets.exceptions.ConnectionClosed:
            logger.debug("WS disconnected: %s", addr)
        except Exception as e:
            logger.error("WS client error %s: %s", addr, e, exc_info=True)
            self._errors += 1
        finally:
            await self._unregister(ws)

    async def _on_message(self, ws: "ServerConnection", raw: str) -> None:
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            return

        action = msg.get("action")

        if action == "subscribe":
            topics = msg.get("topics", [])
            login = int(msg.get("login", 0))
            with self._conns_lock:
                if ws in self._conns:
                    self._conns[ws]["login"] = login
                    for t in topics:
                        self._conns[ws]["topics"].add(t)
                        self._subs[t].add(ws)
            await ws.send(json.dumps({
                "type": "subscription_confirmed",
                "topics": topics,
                "login": login,
                "timestamp": _ts(),
            }))

        elif action == "unsubscribe":
            topics = msg.get("topics", [])
            with self._conns_lock:
                if ws in self._conns:
                    for t in topics:
                        self._conns[ws]["topics"].discard(t)
                        self._subs[t].discard(ws)

        elif action == "ping":
            await ws.send(json.dumps({"type": "pong", "timestamp": _ts()}))

    async def _unregister(self, ws: "ServerConnection") -> None:
        with self._conns_lock:
            info = self._conns.pop(ws, None)
            if info:
                for t in info["topics"]:
                    self._subs[t].discard(ws)

    # ------------------------------------------------------------------
    # 内部：广播
    # ------------------------------------------------------------------

    async def _do_broadcast(
        self,
        topic: str,
        data: Dict[str, Any],
        login: Optional[int],
    ) -> None:
        payload = json.dumps({
            "type": "notification",
            "topic": topic,
            "data": data,
            "timestamp": _ts(),
        })

        targets = []
        with self._conns_lock:
            for ws in list(self._subs.get(topic, set())):
                if ws not in self._conns:
                    continue
                conn_login = self._conns[ws]["login"]
                if login is None or conn_login == 0 or conn_login == login:
                    targets.append(ws)

        if not targets:
            return

        results = await asyncio.gather(
            *[self._send(ws, payload) for ws in targets],
            return_exceptions=True,
        )
        self._sent += sum(1 for r in results if r is True)

    async def _send(self, ws: "ServerConnection", payload: str) -> bool:
        try:
            await ws.send(payload)
            return True
        except websockets.exceptions.ConnectionClosed:
            await self._unregister(ws)
            return False
        except Exception as e:
            logger.error("WS send error: %s", e)
            self._errors += 1
            return False

    # ------------------------------------------------------------------
    # 内部：Pump 事件桥接
    # ------------------------------------------------------------------

    # 系统内部事件，不推送给客户端
    _SKIP = {"pump.start", "pump.stop"}

    def _bridge_loop(self, pumping_manager) -> None:
        """从 PumpingManager 订阅事件并广播到 WS 客户端"""
        from pumping import PumpEvent
        from mt4_types import decode_bytes

        for event in pumping_manager.subscribe():
            if event.event_type in self._SKIP:
                continue
            try:
                data = _event_to_dict(event)
                self.broadcast(event.event_type, data, login=data.get("login"))
            except Exception as e:
                logger.error("Bridge broadcast error: %s", e)


# ------------------------------------------------------------------
# 辅助函数
# ------------------------------------------------------------------

def _ts() -> int:
    return int(datetime.now().timestamp() * 1000)


def _event_to_dict(event) -> dict:
    """将 PumpEvent 转为可序列化的 dict"""
    from mt4_types import (
        TradeRecord, UserRecord, MarginLevel, RequestInfo, decode_bytes
    )
    from mt4_utils import build_trade_dict, build_user_dict, build_margin_dict

    d = event.data
    if d is None:
        return {}

    try:
        if isinstance(d, TradeRecord):
            return build_trade_dict(d)
        if isinstance(d, UserRecord):
            return build_user_dict(d)
        if isinstance(d, MarginLevel):
            return build_margin_dict(d)
        if isinstance(d, RequestInfo):
            return {
                "id":     d.id,
                "login":  d.login,
                "symbol": decode_bytes(d.symbol),
                "cmd":    d.cmd,
                "volume": d.volume,
                "price":  d.price,
            }
    except Exception:
        pass

    return {}


def create_from_env() -> Optional["WebSocketManager"]:
    """从环境变量创建 WebSocketManager，禁用时返回 None"""
    if os.environ.get("MT4_WS_ENABLED", "false").lower() not in ("true", "1", "yes"):
        return None
    return WebSocketManager(
        host=os.environ.get("MT4_WS_HOST", "0.0.0.0"),
        port=int(os.environ.get("MT4_WS_PORT", "8764")),
        auth_token=os.environ.get("MT4_WS_AUTH_TOKEN", ""),
    )
