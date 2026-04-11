"""MT4 查询服务 (QueryService gRPC)"""
import logging
import threading
import time
from typing import Optional, TYPE_CHECKING

import grpc
from pb2 import query_pb2_grpc as rpc
from pb2 import query_pb2 as pb
from pb2 import common_pb2 as cpb

from .base_service import BaseService
from mt4_utils import (
    build_user_dict, build_trade_dict, build_symbol_dict,
    build_group_dict, build_margin_dict, build_online_dict,
    mt4_error, SUCCESS,
)
from mt4_types import (
    UserRecord, TradeRecord, ConSymbol, ConGroup, MarginLevel, OnlineRecord,
    RET_OK,
)

if TYPE_CHECKING:
    from pumping import PumpingManager

logger = logging.getLogger(__name__)

# 内存缓存: 品种列表 (10分钟)
_symbols_cache = {"data": None, "expires": 0}
_symbols_lock = threading.Lock()
SYMBOLS_TTL = 600


def _make_user(d: dict) -> cpb.MT4User:
    return cpb.MT4User(**{k: v for k, v in d.items() if hasattr(cpb.MT4User, k)})


def _make_trade(d: dict) -> cpb.MT4Trade:
    return cpb.MT4Trade(**{k: v for k, v in d.items() if hasattr(cpb.MT4Trade, k)})


def _make_symbol(d: dict) -> cpb.MT4Symbol:
    return cpb.MT4Symbol(**{k: v for k, v in d.items() if hasattr(cpb.MT4Symbol, k)})


def _make_group(d: dict) -> cpb.MT4Group:
    return cpb.MT4Group(**{k: v for k, v in d.items() if hasattr(cpb.MT4Group, k)})


def _make_margin(d: dict) -> cpb.MT4MarginLevel:
    return cpb.MT4MarginLevel(**{k: v for k, v in d.items() if hasattr(cpb.MT4MarginLevel, k)})


def _make_online(d: dict) -> cpb.MT4OnlineRecord:
    return cpb.MT4OnlineRecord(**{k: v for k, v in d.items() if hasattr(cpb.MT4OnlineRecord, k)})


class QueryService(BaseService, rpc.QueryServiceServicer):

    def __init__(self, pool, pumping_manager: Optional["PumpingManager"] = None):
        super().__init__(pool)
        self._pumping = pumping_manager

    # ---- GetUser ----

    def GetUser(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                records = cw.conn.user_records_request([request.login])
        except Exception as e:
            return pb.GetUserResponse(ret_code=-1, ret_msg=str(e))

        if not records:
            return pb.GetUserResponse(ret_code=13, ret_msg="User not found")

        user = _make_user(build_user_dict(records[0]))
        return pb.GetUserResponse(ret_code=0, ret_msg="OK", user=user)

    # ---- GetUsers ----

    def GetUsers(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                if request.login:
                    records = cw.conn.user_records_request([request.login])
                else:
                    group = request.group or ""
                    records = cw.conn.adm_users_request(group) if group else cw.conn.users_request()
        except Exception as e:
            return pb.GetUsersResponse(ret_code=-1, ret_msg=str(e))

        users = [_make_user(build_user_dict(r)) for r in records]
        return pb.GetUsersResponse(ret_code=0, ret_msg="OK", users=users)

    # ---- GetUsersOnline ----

    def GetUsersOnline(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                records = cw.conn.online_request()
        except Exception as e:
            return pb.GetUsersOnlineResponse(ret_code=-1, ret_msg=str(e))

        items = [_make_online(build_online_dict(r)) for r in records]
        return pb.GetUsersOnlineResponse(ret_code=0, ret_msg="OK", records=items)

    # ---- GetOpenOrders ----

    def GetOpenOrders(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                if request.group:
                    records = cw.conn.adm_trades_request(request.group)
                else:
                    records = cw.conn.trades_request()
        except Exception as e:
            return pb.GetOpenOrdersResponse(ret_code=-1, ret_msg=str(e))

        orders = [_make_trade(build_trade_dict(r)) for r in records if r.close_time == 0]
        return pb.GetOpenOrdersResponse(ret_code=0, ret_msg="OK", orders=orders)

    # ---- GetOrdersByLogin ----

    def GetOrdersByLogin(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                records = cw.conn.trades_get_by_login(request.login, request.group)
        except Exception as e:
            return pb.GetOrdersByLoginResponse(ret_code=-1, ret_msg=str(e))

        orders = [_make_trade(build_trade_dict(r)) for r in records]
        return pb.GetOrdersByLoginResponse(ret_code=0, ret_msg="OK", orders=orders)

    # ---- GetHistory ----

    def GetHistory(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                records = cw.conn.trades_user_history(
                    request.login, request.from_time, request.to_time
                )
        except Exception as e:
            return pb.GetHistoryResponse(ret_code=-1, ret_msg=str(e))

        trades = [_make_trade(build_trade_dict(r)) for r in records]
        return pb.GetHistoryResponse(ret_code=0, ret_msg="OK", trades=trades)

    # ---- GetSymbol ----

    def GetSymbol(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                sym = cw.conn.symbol_get(request.symbol)
        except Exception as e:
            return pb.GetSymbolResponse(ret_code=-1, ret_msg=str(e))

        if sym is None:
            return pb.GetSymbolResponse(ret_code=13, ret_msg="Symbol not found")

        return pb.GetSymbolResponse(ret_code=0, ret_msg="OK",
                                    symbol=_make_symbol(build_symbol_dict(sym)))

    # ---- GetAllSymbols ----

    def GetAllSymbols(self, request, context):
        now = time.time()
        with _symbols_lock:
            if _symbols_cache["data"] and now < _symbols_cache["expires"]:
                return _symbols_cache["data"]

        try:
            with self._pool.get_connection() as cw:
                cw.conn.symbols_refresh()
                records = cw.conn.symbols_get_all()
        except Exception as e:
            return pb.GetAllSymbolsResponse(ret_code=-1, ret_msg=str(e))

        symbols = [_make_symbol(build_symbol_dict(r)) for r in records]
        resp = pb.GetAllSymbolsResponse(ret_code=0, ret_msg="OK", symbols=symbols)

        with _symbols_lock:
            _symbols_cache["data"] = resp
            _symbols_cache["expires"] = now + SYMBOLS_TTL

        return resp

    # ---- GetGroups ----

    def GetGroups(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                records = cw.conn.groups_request()
        except Exception as e:
            return pb.GetGroupsResponse(ret_code=-1, ret_msg=str(e))

        groups = [_make_group(build_group_dict(r)) for r in records]
        return pb.GetGroupsResponse(ret_code=0, ret_msg="OK", groups=groups)

    # ---- GetMarginLevel ----

    def GetMarginLevel(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                level = cw.conn.margin_level_get(request.login)
        except Exception as e:
            return pb.GetMarginLevelResponse(ret_code=-1, ret_msg=str(e))

        if level is None:
            return pb.GetMarginLevelResponse(ret_code=13, ret_msg="Login not found or no positions")

        return pb.GetMarginLevelResponse(ret_code=0, ret_msg="OK",
                                         level=_make_margin(build_margin_dict(level)))

    # ---- GetAllMarginLevels ----

    def GetAllMarginLevels(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                records = cw.conn.margins_get()
        except Exception as e:
            return pb.GetAllMarginLevelsResponse(ret_code=-1, ret_msg=str(e))

        levels = [_make_margin(build_margin_dict(r)) for r in records]
        return pb.GetAllMarginLevelsResponse(ret_code=0, ret_msg="OK", levels=levels)

    # ---- GetKlines ----

    def GetKlines(self, request, context):
        """获取历史 K 线数据。

        Args:
            symbol:    品种名称 (必填)
            period:    分钟数，如 1/5/15/30/60/240/1440
            from_time: 开始 unix 时间 (0=不限)
            count:     最多条数 (0 默认 1000，最大 5000)
        """
        symbol    = request.symbol
        period    = request.period or 60
        from_time = request.from_time or 0
        count     = min(request.count or 1000, 5000)

        if not symbol:
            return pb.GetKlinesResponse(ret_code=3, ret_msg="symbol is required")

        try:
            with self._pool.get_connection() as cw:
                bars = cw.conn.chart_request(symbol, period, from_time, count)
        except Exception as e:
            logger.error("GetKlines error: %s", e)
            return pb.GetKlinesResponse(ret_code=-1, ret_msg=str(e))

        klines = [
            pb.MT4Kline(
                time=b.ctm,
                open=b.open,
                high=b.high,
                low=b.low,
                close=b.close,
                volume=b.vol,
            )
            for b in bars
        ]
        return pb.GetKlinesResponse(
            ret_code=0,
            ret_msg="OK",
            symbol=symbol,
            period=period,
            bars=klines,
        )

    # ---- StreamEvents ----

    def StreamEvents(self, request, context):
        """实时推送 Pumping 事件流"""
        if self._pumping is None:
            context.set_code(grpc.StatusCode.UNAVAILABLE)
            context.set_details("Pumping not enabled (MT4_PUMPING_ENABLED=false)")
            return

        event_types = list(request.event_types) or None

        for event in self._pumping.subscribe(event_types):
            if not context.is_active():
                break

            stream_event = pb.StreamEvent(
                event_type=event.event_type,
                trans_type=event.trans_type,
                timestamp=event.timestamp,
            )

            # 填充数据字段
            from mt4_types import UserRecord, TradeRecord, MarginLevel
            if event.data is not None:
                if isinstance(event.data, TradeRecord):
                    stream_event.trade.CopyFrom(_make_trade(build_trade_dict(event.data)))
                elif isinstance(event.data, UserRecord):
                    stream_event.user.CopyFrom(_make_user(build_user_dict(event.data)))
                elif isinstance(event.data, MarginLevel):
                    stream_event.margin.CopyFrom(_make_margin(build_margin_dict(event.data)))

            yield stream_event
