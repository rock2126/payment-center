"""WebSocket 推送管理器

支持将 MT5 事件实时推送到 WebSocket 客户端
"""
import logging
import json
import asyncio
import threading
from typing import Dict, Set, Any, Optional
from collections import defaultdict
from datetime import datetime

logger = logging.getLogger(__name__)

# 尝试导入 WebSocket 库
try:
    import websockets
    from websockets.asyncio.server import ServerConnection
    WEBSOCKETS_AVAILABLE = True
except ImportError:
    WEBSOCKETS_AVAILABLE = False
    logger.warning("websockets library not available. Install with: pip install websockets")


class WebSocketManager:
    """WebSocket 推送管理器
    
    功能:
    - 管理 WebSocket 连接
    - 按主题订阅（orders, quotes, configs 等）
    - 广播消息到订阅者
    - 支持用户级别过滤
    """
    
    def __init__(self, host: str = "0.0.0.0", port: int = 8765, auth_token: str = ""):
        """初始化 WebSocket 管理器
        
        Args:
            host: WebSocket 服务器监听地址
            port: WebSocket 服务器监听端口
            auth_token: 可选鉴权 Token，非空时客户端必须携带 ?auth=<token> 连接
        """
        if not WEBSOCKETS_AVAILABLE:
            raise RuntimeError("websockets library not installed")
        
        self.host = host
        self.port = port
        self.auth_token = auth_token
        self.server = None
        self._loop = None
        self._thread = None
        self._pump_bridge_thread = None
        self._server_ready = threading.Event()  # 服务器真正监听后设置
        self._stop_event: Optional[asyncio.Event] = None  # 在 _async_serve 中初始化
        
        # 连接管理: {websocket: {"user_id": int, "topics": Set[str]}}
        self._connections: Dict[ServerConnection, Dict[str, Any]] = {}
        self._connections_lock = threading.Lock()
        
        # 主题订阅者: {topic: Set[websocket]}
        self._topic_subscribers: Dict[str, Set[ServerConnection]] = defaultdict(set)
        
        # 统计信息
        self._messages_sent = 0
        self._errors_count = 0
        self._start_time = datetime.now()
        
        logger.info("WebSocketManager initialized (host=%s, port=%d)", host, port)
    
    async def _handle_client(self, websocket: ServerConnection):
        """处理客户端连接"""
        client_info = f"{websocket.remote_address}"
        path = websocket.request.path

        # 鉴权：若设置了 auth_token，则校验 URL 中的 ?auth= 参数
        if self.auth_token:
            from urllib.parse import urlparse, parse_qs
            parsed = urlparse(path)
            token_param = parse_qs(parsed.query).get("auth", [None])[0]
            if token_param != self.auth_token:
                logger.warning("WebSocket auth failed from %s (path=%s)", client_info, path)
                await websocket.close(code=4401, reason="Unauthorized")
                return

        logger.info("WebSocket client connected: %s (path=%s)", client_info, path)
        
        with self._connections_lock:
            self._connections[websocket] = {
                "user_id": 0,  # 默认订阅所有用户
                "topics": set(),
                "connected_at": datetime.now(),
            }
        
        try:
            # 发送欢迎消息
            await websocket.send(json.dumps({
                "type": "welcome",
                "message": "Connected to MT5 WebSocket Server",
                "timestamp": int(datetime.now().timestamp() * 1000),
            }))
            
            # 处理客户端消息
            async for message in websocket:
                await self._handle_message(websocket, message)
                
        except websockets.exceptions.ConnectionClosed:
            logger.info("WebSocket client disconnected: %s", client_info)
        except Exception as e:
            logger.error("WebSocket client error: %s - %s", client_info, e, exc_info=True)
            self._errors_count += 1
        finally:
            await self._unregister_client(websocket)
    
    async def _handle_message(self, websocket: ServerConnection, message: str):
        """处理客户端发送的消息"""
        try:
            data = json.loads(message)
            action = data.get("action")
            
            if action == "subscribe":
                # 订阅主题
                topics = data.get("topics", [])
                user_id = data.get("user_id", 0)
                
                with self._connections_lock:
                    if websocket in self._connections:
                        self._connections[websocket]["user_id"] = user_id
                        for topic in topics:
                            self._connections[websocket]["topics"].add(topic)
                            self._topic_subscribers[topic].add(websocket)
                
                logger.info("Client subscribed: user_id=%d, topics=%s", user_id, topics)
                
                await websocket.send(json.dumps({
                    "type": "subscription_confirmed",
                    "topics": topics,
                    "user_id": user_id,
                    "timestamp": int(datetime.now().timestamp() * 1000),
                }))
            
            elif action == "unsubscribe":
                # 取消订阅
                topics = data.get("topics", [])
                
                with self._connections_lock:
                    if websocket in self._connections:
                        for topic in topics:
                            self._connections[websocket]["topics"].discard(topic)
                            self._topic_subscribers[topic].discard(websocket)
                
                logger.info("Client unsubscribed: topics=%s", topics)
            
            elif action == "ping":
                # 心跳
                await websocket.send(json.dumps({
                    "type": "pong",
                    "timestamp": int(datetime.now().timestamp() * 1000),
                }))
            
            else:
                logger.warning("Unknown action: %s", action)
                
        except json.JSONDecodeError:
            logger.error("Invalid JSON message: %s", message)
        except Exception as e:
            logger.error("Message handling error: %s", e, exc_info=True)
            self._errors_count += 1
    
    async def _unregister_client(self, websocket: ServerConnection):
        """注销客户端"""
        with self._connections_lock:
            if websocket in self._connections:
                # 从所有主题中移除
                topics = self._connections[websocket]["topics"]
                for topic in topics:
                    self._topic_subscribers[topic].discard(websocket)
                
                # 移除连接
                del self._connections[websocket]
                
                logger.info("Client unregistered (remaining: %d)", len(self._connections))
    
    def broadcast(self, topic: str, data: Dict[str, Any], user_id: Optional[int] = None):
        """广播消息到订阅者
        
        Args:
            topic: 主题名称 (orders, quotes, configs 等)
            data: 要发送的数据
            user_id: 可选，只发送给特定用户（None 表示所有用户）
        """
        if not self._server_ready.is_set():
            logger.debug("WebSocket server not ready yet, dropping broadcast")
            return
        if not self._loop or not self._loop.is_running():
            logger.warning("WebSocket server not running, cannot broadcast")
            return
        
        asyncio.run_coroutine_threadsafe(
            self._async_broadcast(topic, data, user_id),
            self._loop
        )
    
    async def _async_broadcast(self, topic: str, data: Dict[str, Any], user_id: Optional[int]):
        """异步广播消息"""
        message = json.dumps({
            "type": "notification",
            "topic": topic,
            "data": data,
            "timestamp": int(datetime.now().timestamp() * 1000),
        })
        
        subscribers = []
        with self._connections_lock:
            for websocket in self._topic_subscribers.get(topic, set()):
                if websocket in self._connections:
                    conn_info = self._connections[websocket]
                    # 检查用户过滤
                    if user_id is None or conn_info["user_id"] == 0 or conn_info["user_id"] == user_id:
                        subscribers.append(websocket)
        
        if not subscribers:
            return
        
        # 并发发送
        tasks = [self._send_to_client(ws, message) for ws in subscribers]
        results = await asyncio.gather(*tasks, return_exceptions=True)
        
        success_count = sum(1 for r in results if r is True)
        self._messages_sent += success_count
        
        logger.debug("Broadcast to %d/%d subscribers on topic '%s'", 
                    success_count, len(subscribers), topic)
    
    async def _send_to_client(self, websocket: ServerConnection, message: str) -> bool:
        """发送消息到单个客户端"""
        try:
            await websocket.send(message)
            return True
        except websockets.exceptions.ConnectionClosed:
            logger.debug("Client connection closed during send")
            await self._unregister_client(websocket)
            return False
        except Exception as e:
            logger.error("Send error: %s", e)
            self._errors_count += 1
            return False
    
    def start(self):
        """启动 WebSocket 服务器（在独立线程中）"""
        if self._thread and self._thread.is_alive():
            logger.warning("WebSocket server already running")
            return

        self._stop_event = None
        self._thread = threading.Thread(target=self._run_server, daemon=True)
        self._thread.start()
        logger.info("WebSocket server starting on %s:%d", self.host, self.port)

    def _run_server(self):
        """在新事件循环中运行服务器（兼容 websockets 14.x 新 API）"""
        try:
            asyncio.run(self._async_serve())
        except Exception as e:
            logger.error("WebSocket server _run_server crashed: %s", e, exc_info=True)
        finally:
            self._server_ready.clear()
            self._loop = None
            logger.info("WebSocket server stopped")

    async def _async_serve(self):
        """在已运行的事件循环中启动 WebSocket 服务（websockets 14.x async with 风格）"""
        self._loop = asyncio.get_running_loop()
        self._stop_event = asyncio.Event()

        async with websockets.serve(
            self._handle_client,
            self.host,
            self.port,
            ping_interval=30,
            ping_timeout=10,
        ):
            self._loop.call_soon(self._server_ready.set)
            logger.info("WebSocket server running on ws://%s:%d", self.host, self.port)
            await self._stop_event.wait()

    def stop(self):
        """停止 WebSocket 服务器"""
        if self._loop and self._loop.is_running() and self._stop_event:
            self._loop.call_soon_threadsafe(self._stop_event.set)
            if self._thread:
                self._thread.join(timeout=5)
            logger.info("WebSocket server stopped")
    
    def get_stats(self) -> Dict[str, Any]:
        """获取统计信息"""
        with self._connections_lock:
            uptime = (datetime.now() - self._start_time).total_seconds()
            return {
                "active_connections": len(self._connections),
                "topic_subscriptions": {
                    topic: len(subscribers) 
                    for topic, subscribers in self._topic_subscribers.items()
                },
                "messages_sent": self._messages_sent,
                "errors_count": self._errors_count,
                "uptime_seconds": uptime,
            }

    def start_pump_bridge(self, pumping_manager) -> None:
        """将 PumpingManager 的实时事件桥接到 WebSocket 广播。

        在 WebSocket 服务器启动之后调用。会在独立守护线程中持续消费
        PumpingManager 的事件并通过 broadcast() 推送给所有订阅者。

        Args:
            pumping_manager: 已启动的 PumpingManager 实例
        """
        if self._pump_bridge_thread and self._pump_bridge_thread.is_alive():
            logger.warning("Pump bridge already running")
            return

        self._pump_bridge_thread = threading.Thread(
            target=self._pump_bridge_loop,
            args=(pumping_manager,),
            daemon=True,
            name="WS-PumpBridge",
        )
        self._pump_bridge_thread.start()
        logger.info("WebSocket pump bridge started")

    def _pump_bridge_loop(self, pumping_manager) -> None:
        """后台线程：从 PumpingManager 消费事件并广播到 WS 客户端。"""
        # 系统/心跳类事件不需要推送给客户端
        SKIP_TYPES = {
            "system.connected",
            "system.disconnected",
            "system.error",
            "system.heartbeat",
            "system.unsubscribed",
        }

        # 交易事件类型：在广播时附加该 login 的完整持仓/挂单/账户快照，
        # 供 Go pushgw 直接使用而无需回调 Brokeree gRPC 拉取。
        TRADE_EVENT_TYPES = {
            "order.add", "order.update", "order.fill", "order.delete",
            "position.add", "position.update", "position.delete",
            "deal.add",
        }

        sub_id = pumping_manager.dispatcher.subscribe(subscriber_id="ws-bridge")
        logger.info("Pump bridge subscribed to PumpingManager (sub_id=%s)", sub_id)

        try:
            while True:
                events = pumping_manager.dispatcher.get_events(sub_id, timeout=1.0)
                for event in events:
                    if event.event_type in SKIP_TYPES:
                        continue
                    try:
                        if event.event_type in TRADE_EVENT_TYPES:
                            # 为交易事件附加该 login 的完整快照
                            login = event.data.get('login', 0)
                            broadcast_data = dict(event.data)
                            if login:
                                broadcast_data['_positions'] = [
                                    p for p in list(pumping_manager._last_positions.values())
                                    if p.get('login') == login
                                ]
                                broadcast_data['_orders'] = [
                                    o for o in list(pumping_manager._last_orders.values())
                                    if o.get('login') == login
                                ]
                                acc = pumping_manager._last_account.get(login)
                                if acc:
                                    broadcast_data['_account'] = acc
                            self.broadcast(event.event_type, broadcast_data)
                        else:
                            self.broadcast(event.event_type, event.data)
                    except Exception as exc:
                        logger.error("Pump bridge broadcast error: %s", exc)
        except Exception as exc:
            logger.error("Pump bridge loop crashed: %s", exc, exc_info=True)
        finally:
            try:
                pumping_manager.dispatcher.unsubscribe(sub_id)
            except Exception:
                pass
            logger.warning("Pump bridge loop exited")
