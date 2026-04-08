"""MT4 WebSocket 路由 — /api/v1/ws/*

通过 FastAPI WebSocket 暴露 gRPC 服务端流接口，与独立 WebSocket 服务互为补充。
同一端口 (HTTP_PORT)，无需额外开放防火墙端口。

端点列表:
  WS  /api/v1/ws/events          实时事件流 (对应 gRPC QueryService.StreamEvents)
  WS  /api/v1/ws/dealer          经纪商请求流 (对应 gRPC DealerService.StreamRequests)

协议 (JSON):
  连接: ws://host:8080/api/v1/ws/events?auth=<token>&topics=trade.add,quote&login=5001
  服务端推送:
    {"type":"event","topic":"trade.add","data":{...},"timestamp":1234567890}
    {"type":"heartbeat","timestamp":1234567890}
    {"type":"error","message":"..."}
  客户端消息:
    {"action":"ping"}  →  {"type":"pong","timestamp":...}
    {"action":"subscribe","topics":["trade.add"],"login":5001}
    {"action":"unsubscribe","topics":["quote"]}
"""
import asyncio
import json
import logging
import os
import time
from typing import Optional

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from fastapi.websockets import WebSocketState

from http_utils import _Ctx, _R

logger = logging.getLogger(__name__)
router = APIRouter()

_HEARTBEAT_INTERVAL = 15  # 秒


def _auth_token() -> str:
    return os.environ.get("MT4_WS_AUTH_TOKEN", "")


def _check_auth(token: Optional[str]) -> bool:
    expected = _auth_token()
    if not expected:
        return True
    return token == expected


def _ts() -> int:
    return int(time.time() * 1000)


async def _send_json(ws: WebSocket, data: dict) -> bool:
    try:
        if ws.client_state == WebSocketState.CONNECTED:
            await ws.send_text(json.dumps(data))
            return True
    except Exception:
        pass
    return False


# ---------------------------------------------------------------------------
# /api/v1/ws/events  — QueryService.StreamEvents via WebSocket
# ---------------------------------------------------------------------------

@router.websocket("/events")
async def ws_stream_events(
    ws: WebSocket,
    auth: Optional[str] = None,
    topics: Optional[str] = None,
    login: int = 0,
):
    """
    实时事件流 WebSocket。

    连接参数 (query string):
    - auth:   认证 token (AUTH_ENABLED=true 时必填)
    - topics: 逗号分隔的事件类型 (空=所有), 如 trade.add,trade.update,margin.call
    - login:  过滤指定账户 login (0=全部)
    """
    await ws.accept()

    if not _check_auth(auth):
        await _send_json(ws, {"type": "error", "message": "Unauthorized"})
        await ws.close(code=4401)
        return

    pumping = ws.app.state.pumping
    if pumping is None:
        await _send_json(ws, {"type": "error", "message": "Pumping not enabled on server"})
        await ws.close(code=4503)
        return

    topic_filter = set(t.strip() for t in topics.split(",") if t.strip()) if topics else None

    await _send_json(ws, {
        "type": "welcome",
        "message": "MT4 event stream connected",
        "topics": list(topic_filter) if topic_filter else "all",
        "login": login,
        "timestamp": _ts(),
    })

    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=256)

    def _pump_to_queue():
        """在阻塞线程中订阅 pumping 事件，然后投入 asyncio queue"""
        try:
            from mt4_types import TradeRecord, UserRecord, MarginLevel
            from mt4_utils import build_trade_dict, build_user_dict, build_margin_dict

            for event in pumping.subscribe(list(topic_filter) if topic_filter else None):
                # 过滤 login
                data = {}
                try:
                    if isinstance(event.data, TradeRecord):
                        data = build_trade_dict(event.data)
                    elif isinstance(event.data, UserRecord):
                        data = build_user_dict(event.data)
                    elif isinstance(event.data, MarginLevel):
                        data = build_margin_dict(event.data)
                except Exception:
                    pass

                if login and data.get("login") and data.get("login") != login:
                    continue

                payload = {
                    "type": "event",
                    "topic": event.event_type,
                    "data": data,
                    "timestamp": event.timestamp,
                }
                asyncio.run_coroutine_threadsafe(queue.put(payload), loop)
        except Exception as e:
            asyncio.run_coroutine_threadsafe(
                queue.put({"type": "error", "message": str(e)}), loop
            )

    import threading
    t = threading.Thread(target=_pump_to_queue, daemon=True)
    t.start()

    last_hb = time.time()
    try:
        while True:
            # 心跳
            now = time.time()
            if now - last_hb >= _HEARTBEAT_INTERVAL:
                ok = await _send_json(ws, {"type": "heartbeat", "timestamp": _ts()})
                if not ok:
                    break
                last_hb = now

            # 消费 queue（非阻塞轮询）
            try:
                item = queue.get_nowait()
                ok = await _send_json(ws, item)
                if not ok:
                    break
            except asyncio.QueueEmpty:
                pass

            # 接收客户端控制消息（非阻塞）
            try:
                raw = await asyncio.wait_for(ws.receive_text(), timeout=0.05)
                msg = json.loads(raw)
                if msg.get("action") == "ping":
                    await _send_json(ws, {"type": "pong", "timestamp": _ts()})
                elif msg.get("action") == "subscribe" and msg.get("topics"):
                    if topic_filter is not None:
                        topic_filter.update(msg["topics"])
                elif msg.get("action") == "unsubscribe" and msg.get("topics"):
                    if topic_filter is not None:
                        topic_filter -= set(msg["topics"])
            except asyncio.TimeoutError:
                pass
            except WebSocketDisconnect:
                break
            except Exception:
                break

    except WebSocketDisconnect:
        pass
    finally:
        logger.info("WS /events client disconnected (login=%d)", login)


# ---------------------------------------------------------------------------
# /api/v1/ws/dealer  — DealerService.StreamRequests via WebSocket
# ---------------------------------------------------------------------------

@router.websocket("/dealer")
async def ws_stream_dealer(
    ws: WebSocket,
    auth: Optional[str] = None,
):
    """
    经纪商请求流 WebSocket (只读推送)。

    连接参数:
    - auth: 认证 token

    服务端推送经纪商待处理请求:
      {"type":"dealer_request","data":{...},"timestamp":...}
    """
    await ws.accept()

    if not _check_auth(auth):
        await _send_json(ws, {"type": "error", "message": "Unauthorized"})
        await ws.close(code=4401)
        return

    pumping = ws.app.state.pumping
    if pumping is None:
        await _send_json(ws, {"type": "error", "message": "Pumping not enabled on server"})
        await ws.close(code=4503)
        return

    await _send_json(ws, {
        "type": "welcome",
        "message": "MT4 dealer request stream connected",
        "timestamp": _ts(),
    })

    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=128)

    def _pump_dealer():
        try:
            from mt4_types import RequestInfo, decode_bytes
            for event in pumping.subscribe(["dealer.request"]):
                d = event.data
                if not isinstance(d, RequestInfo):
                    continue
                payload = {
                    "type": "dealer_request",
                    "data": {
                        "id":     d.id,
                        "login":  d.login,
                        "symbol": decode_bytes(d.symbol),
                        "cmd":    d.cmd,
                        "volume": d.volume,
                        "price":  d.price,
                    },
                    "timestamp": _ts(),
                }
                asyncio.run_coroutine_threadsafe(queue.put(payload), loop)
        except Exception as e:
            asyncio.run_coroutine_threadsafe(
                queue.put({"type": "error", "message": str(e)}), loop
            )

    import threading
    threading.Thread(target=_pump_dealer, daemon=True).start()

    last_hb = time.time()
    try:
        while True:
            now = time.time()
            if now - last_hb >= _HEARTBEAT_INTERVAL:
                ok = await _send_json(ws, {"type": "heartbeat", "timestamp": _ts()})
                if not ok:
                    break
                last_hb = now

            try:
                item = queue.get_nowait()
                ok = await _send_json(ws, item)
                if not ok:
                    break
            except asyncio.QueueEmpty:
                pass

            try:
                raw = await asyncio.wait_for(ws.receive_text(), timeout=0.05)
                if json.loads(raw).get("action") == "ping":
                    await _send_json(ws, {"type": "pong", "timestamp": _ts()})
            except asyncio.TimeoutError:
                pass
            except WebSocketDisconnect:
                break
            except Exception:
                break

    except WebSocketDisconnect:
        pass
    finally:
        logger.info("WS /dealer client disconnected")
