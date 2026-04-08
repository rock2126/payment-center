"""MT5 WebSocket 路由 — /api/v1/ws/*

通过 FastAPI WebSocket 暴露 gRPC 服务端流接口。

端点列表:
  WS  /api/v1/ws/events         通用事件流 (NotificationService.StreamEvents)
  WS  /api/v1/ws/orders         订单通知  (NotificationService.SubscribeOrderNotifications)
  WS  /api/v1/ws/deals          成交通知  (NotificationService.SubscribeDealNotifications)
  WS  /api/v1/ws/positions      持仓通知  (NotificationService.SubscribePositionNotifications)
  WS  /api/v1/ws/margin-calls   追保通知  (NotificationService.SubscribeMarginCallNotifications)
  WS  /api/v1/ws/quotes         行情推送  (QuotesService.SubscribeQuotes)

协议 (JSON):
  连接: ws://host:8080/api/v1/ws/events?auth=<token>&event_types=ORDER_ADD,DEAL_ADD&login=5001
  服务端推送:
    {"type":"event","event_type":"ORDER_ADD","data":{...},"timestamp":N}
    {"type":"heartbeat","timestamp":N}
    {"type":"error","message":"..."}
  客户端消息:
    {"action":"ping"}  →  {"type":"pong","timestamp":...}
"""
import asyncio
import json
import logging
import os
import time
from typing import Optional

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from fastapi.websockets import WebSocketState

logger = logging.getLogger(__name__)
router = APIRouter()

_HEARTBEAT_INTERVAL = 15  # 秒


def _auth_token() -> str:
    return os.environ.get("MT5_WS_AUTH_TOKEN", "")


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


async def _run_ws_loop(ws: WebSocket, queue: asyncio.Queue) -> None:
    """
    通用 WebSocket 主循环：
    - 消费 queue 中的事件并推送给客户端
    - 每隔 _HEARTBEAT_INTERVAL 秒发送心跳
    - 处理客户端 ping/close 消息
    """
    last_hb = time.time()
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


# 交易事件需要附加持仓/挂单/账户快照 (供外部系统如 pushgateway 直接使用，避免额外 gRPC 回调)
_TRADE_SNAPSHOT_TYPES = {
    "order.add", "order.update", "order.delete",
    "position.add", "position.update", "position.delete",
    "deal.add",
}
# pumping EventType 控制事件的字符串值
_ET_UNSUBSCRIBED = "system.unsubscribed"
_ET_HEARTBEAT    = "system.heartbeat"


def _make_dispatcher_thread(pumping, event_types, loop, queue, login=0, symbols=None):
    """
    返回一个守护线程，订阅 MT5 pumping_manager.dispatcher 并把事件放入 asyncio queue。

    event_types 应使用 EventType 枚举的字符串值，如 "order.add"、"tick" 等。
    """
    import threading

    def _run():
        subscriber_id = None
        try:
            subscriber_id = pumping.dispatcher.subscribe(event_types=event_types)
            for event in pumping.dispatcher.get_events(subscriber_id, timeout=5.0):
                et = getattr(event, "event_type", "")

                # 控制事件：系统.unsubscribed → 退出；系统.heartbeat → 跳过
                if et == _ET_UNSUBSCRIBED:
                    break
                if et == _ET_HEARTBEAT or not et:
                    continue

                data = dict(event.data) if isinstance(event.data, dict) else {}

                # login 过滤
                if login and data.get("login") and data["login"] != login:
                    continue

                # symbols 过滤（tick 事件）
                if symbols and data.get("symbol") and data["symbol"] not in symbols:
                    continue

                # 交易事件附加快照（持仓/挂单/账户），便于下游消费方无需额外查询
                if et in _TRADE_SNAPSHOT_TYPES:
                    login_id = data.get("login", 0)
                    if login_id:
                        try:
                            data["_positions"] = [
                                p for p in list(pumping._last_positions.values())
                                if p.get("login") == login_id
                            ]
                            data["_orders"] = [
                                o for o in list(pumping._last_orders.values())
                                if o.get("login") == login_id
                            ]
                            acc = pumping._last_account.get(login_id)
                            if acc:
                                data["_account"] = acc
                        except Exception:
                            pass

                payload = {
                    "type": "event",
                    "event_type": et,
                    "data": data,
                    "timestamp": getattr(event, "timestamp", _ts()),
                }
                asyncio.run_coroutine_threadsafe(queue.put(payload), loop)
        except Exception as e:
            asyncio.run_coroutine_threadsafe(
                queue.put({"type": "error", "message": str(e)}), loop
            )
        finally:
            if subscriber_id is not None:
                try:
                    pumping.dispatcher.unsubscribe(subscriber_id)
                except Exception:
                    pass

    return threading.Thread(target=_run, daemon=True)


# ---------------------------------------------------------------------------
# 通用接入检查
# ---------------------------------------------------------------------------

async def _ws_accept(ws: WebSocket, auth: Optional[str]) -> bool:
    await ws.accept()
    if not _check_auth(auth):
        await _send_json(ws, {"type": "error", "message": "Unauthorized"})
        await ws.close(code=4401)
        return False
    pumping = ws.app.state.pumping
    if pumping is None:
        await _send_json(ws, {"type": "error", "message": "Pumping not enabled on server"})
        await ws.close(code=4503)
        return False
    return True


# ---------------------------------------------------------------------------
# /api/v1/ws/events  — NotificationService.StreamEvents
# ---------------------------------------------------------------------------

@router.websocket("/events")
async def ws_stream_events(
    ws: WebSocket,
    auth: Optional[str] = None,
    event_types: Optional[str] = None,
    login: int = 0,
    symbols: Optional[str] = None,
):
    """
    通用事件流。

    - event_types: 逗号分隔, 使用 EventType 值, 如 order.add,deal.add,tick (空=所有)
    - login:       过滤账户号
    - symbols:     逗号分隔品种 (空=所有)
    """
    if not await _ws_accept(ws, auth):
        return

    et_list = [t.strip() for t in event_types.split(",") if t.strip()] if event_types else None
    sym_set  = set(s.strip() for s in symbols.split(",") if s.strip()) if symbols else None

    await _send_json(ws, {
        "type": "welcome",
        "message": "MT5 event stream connected",
        "event_types": et_list or "all",
        "login": login,
        "symbols": list(sym_set) if sym_set else "all",
        "timestamp": _ts(),
    })

    loop  = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=512)

    t = _make_dispatcher_thread(ws.app.state.pumping, et_list, loop, queue, login=login, symbols=sym_set)
    t.start()

    try:
        await _run_ws_loop(ws, queue)
    except WebSocketDisconnect:
        pass
    finally:
        logger.info("WS /events disconnected (login=%d)", login)


# ---------------------------------------------------------------------------
# /api/v1/ws/orders  — SubscribeOrderNotifications
# ---------------------------------------------------------------------------

@router.websocket("/orders")
async def ws_orders(
    ws: WebSocket,
    auth: Optional[str] = None,
    login: int = 0,
):
    """订单通知流 (ORDER_ADD / ORDER_UPDATE / ORDER_DELETE)"""
    if not await _ws_accept(ws, auth):
        return

    await _send_json(ws, {"type": "welcome", "message": "Order notification stream", "timestamp": _ts()})

    loop  = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=256)

    ORDER_TYPES = ["order.add", "order.update", "order.delete"]
    t = _make_dispatcher_thread(ws.app.state.pumping, ORDER_TYPES, loop, queue, login=login)
    t.start()

    try:
        await _run_ws_loop(ws, queue)
    except WebSocketDisconnect:
        pass
    finally:
        logger.info("WS /orders disconnected (login=%d)", login)


# ---------------------------------------------------------------------------
# /api/v1/ws/deals  — SubscribeDealNotifications
# ---------------------------------------------------------------------------

@router.websocket("/deals")
async def ws_deals(
    ws: WebSocket,
    auth: Optional[str] = None,
    login: int = 0,
):
    """成交通知流 (deal.add)"""
    if not await _ws_accept(ws, auth):
        return

    await _send_json(ws, {"type": "welcome", "message": "Deal notification stream", "timestamp": _ts()})

    loop  = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=256)

    DEAL_TYPES = ["deal.add"]
    t = _make_dispatcher_thread(ws.app.state.pumping, DEAL_TYPES, loop, queue, login=login)
    t.start()

    try:
        await _run_ws_loop(ws, queue)
    except WebSocketDisconnect:
        pass
    finally:
        logger.info("WS /deals disconnected (login=%d)", login)


# ---------------------------------------------------------------------------
# /api/v1/ws/positions  — SubscribePositionNotifications
# ---------------------------------------------------------------------------

@router.websocket("/positions")
async def ws_positions(
    ws: WebSocket,
    auth: Optional[str] = None,
    login: int = 0,
):
    """持仓通知流 (POSITION_ADD / POSITION_UPDATE / POSITION_DELETE)"""
    if not await _ws_accept(ws, auth):
        return

    await _send_json(ws, {"type": "welcome", "message": "Position notification stream", "timestamp": _ts()})

    loop  = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=256)

    POS_TYPES = ["position.add", "position.update", "position.delete"]
    t = _make_dispatcher_thread(ws.app.state.pumping, POS_TYPES, loop, queue, login=login)
    t.start()

    try:
        await _run_ws_loop(ws, queue)
    except WebSocketDisconnect:
        pass
    finally:
        logger.info("WS /positions disconnected (login=%d)", login)


# ---------------------------------------------------------------------------
# /api/v1/ws/margin-calls  — SubscribeMarginCallNotifications
# ---------------------------------------------------------------------------

@router.websocket("/margin-calls")
async def ws_margin_calls(
    ws: WebSocket,
    auth: Optional[str] = None,
    login: int = 0,
):
    """追保通知流 (margin.call / margin.stopout)"""
    if not await _ws_accept(ws, auth):
        return

    await _send_json(ws, {"type": "welcome", "message": "Margin call notification stream", "timestamp": _ts()})

    loop  = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=128)

    MARGIN_TYPES = ["margin.call", "margin.stopout"]
    t = _make_dispatcher_thread(ws.app.state.pumping, MARGIN_TYPES, loop, queue, login=login)
    t.start()

    try:
        await _run_ws_loop(ws, queue)
    except WebSocketDisconnect:
        pass
    finally:
        logger.info("WS /margin-calls disconnected (login=%d)", login)


# ---------------------------------------------------------------------------
# /api/v1/ws/quotes  — QuotesService.SubscribeQuotes
# ---------------------------------------------------------------------------

@router.websocket("/quotes")
async def ws_quotes(
    ws: WebSocket,
    auth: Optional[str] = None,
    symbols: Optional[str] = None,
):
    """
    行情推送 (tick 事件)。

    - symbols: 逗号分隔品种, 如 EURUSD,GBPUSD (空=所有)
    """
    if not await _ws_accept(ws, auth):
        return

    sym_set = set(s.strip() for s in symbols.split(",") if s.strip()) if symbols else None

    await _send_json(ws, {
        "type": "welcome",
        "message": "Quote stream connected",
        "symbols": list(sym_set) if sym_set else "all",
        "timestamp": _ts(),
    })

    loop  = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=2048)

    QUOTE_TYPES = ["tick"]
    t = _make_dispatcher_thread(ws.app.state.pumping, QUOTE_TYPES, loop, queue, symbols=sym_set)
    t.start()

    try:
        await _run_ws_loop(ws, queue)
    except WebSocketDisconnect:
        pass
    finally:
        logger.info("WS /quotes disconnected")
