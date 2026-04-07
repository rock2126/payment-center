"""MT4 查询路由 — /api/v1/query/*

路由列表:
  GET  /api/v1/query/users/{login}        单账户信息 (GetUser)
  GET  /api/v1/query/users                账户列表 (GetUsers)
  GET  /api/v1/query/users/online         在线账户 (GetUsersOnline)
  GET  /api/v1/query/orders               所有开仓 (GetOpenOrders)
  GET  /api/v1/query/orders/login/{login} 账户订单 (GetOrdersByLogin)
  GET  /api/v1/query/history/{login}      历史记录 (GetHistory)
  GET  /api/v1/query/symbols/{symbol}     单品种 (GetSymbol)
  GET  /api/v1/query/symbols              所有品种 (GetAllSymbols)
  GET  /api/v1/query/groups               账户组 (GetGroups)
  GET  /api/v1/query/margin/{login}       单账户保证金 (GetMarginLevel)
  GET  /api/v1/query/margin               所有保证金 (GetAllMarginLevels)
  GET  /api/v1/query/klines               K线数据 (GetKlines)
"""
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel

from http_utils import _Ctx, _R, require_auth
from services.query_service import QueryService

router = APIRouter()


# ---------------------------------------------------------------------------
# Response helpers
# ---------------------------------------------------------------------------

def _proto_to_dict(msg) -> Dict[str, Any]:
    """将 proto message 转为普通 dict（过滤默认零值）。"""
    try:
        from google.protobuf.json_format import MessageToDict
        return MessageToDict(msg, preserving_proto_field_name=True, including_default_value_fields=False)
    except Exception:
        # 降级：直接读属性
        return {f: getattr(msg, f) for f in msg.DESCRIPTOR.fields_by_name}


class BaseResp(BaseModel):
    ret_code: int
    ret_msg: str


class UserResp(BaseResp):
    user: Optional[Dict[str, Any]] = None


class UsersResp(BaseResp):
    users: List[Dict[str, Any]] = []


class OnlineResp(BaseResp):
    records: List[Dict[str, Any]] = []


class OrdersResp(BaseResp):
    orders: List[Dict[str, Any]] = []


class TradesResp(BaseResp):
    trades: List[Dict[str, Any]] = []


class SymbolResp(BaseResp):
    symbol: Optional[Dict[str, Any]] = None


class SymbolsResp(BaseResp):
    symbols: List[Dict[str, Any]] = []


class GroupsResp(BaseResp):
    groups: List[Dict[str, Any]] = []


class MarginResp(BaseResp):
    level: Optional[Dict[str, Any]] = None


class MarginsResp(BaseResp):
    levels: List[Dict[str, Any]] = []


class KlineItem(BaseModel):
    time: int
    open: float
    high: float
    low: float
    close: float
    volume: int


class KlinesResp(BaseResp):
    symbol: str = ""
    period: int = 0
    bars: List[KlineItem] = []


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

def _svc(req: Request) -> QueryService:
    return QueryService(req.app.state.pool, req.app.state.pumping)


@router.get("/users/{login}", response_model=UserResp, summary="查询单账户 (GetUser)")
async def get_user(login: int, request: Request, _=Depends(require_auth)):
    r = _svc(request).GetUser(_R(login=login), _Ctx())
    user = _proto_to_dict(r.user) if r.ret_code == 0 else None
    return UserResp(ret_code=r.ret_code, ret_msg=r.ret_msg, user=user)


@router.get("/users", response_model=UsersResp, summary="查询账户列表 (GetUsers)")
async def get_users(
    request: Request,
    login: Optional[int] = Query(None, description="指定 login 查单个账户"),
    group: Optional[str] = Query(None, description="按组名筛选 (空=全部)"),
    _=Depends(require_auth),
):
    r = _svc(request).GetUsers(_R(login=login or 0, group=group or ""), _Ctx())
    users = [_proto_to_dict(u) for u in r.users]
    return UsersResp(ret_code=r.ret_code, ret_msg=r.ret_msg, users=users)


@router.get("/users/online", response_model=OnlineResp, summary="在线账户 (GetUsersOnline)")
async def get_users_online(request: Request, _=Depends(require_auth)):
    r = _svc(request).GetUsersOnline(_R(), _Ctx())
    records = [_proto_to_dict(rec) for rec in r.records]
    return OnlineResp(ret_code=r.ret_code, ret_msg=r.ret_msg, records=records)


@router.get("/orders", response_model=OrdersResp, summary="所有开仓订单 (GetOpenOrders)")
async def get_open_orders(
    request: Request,
    group: Optional[str] = Query(None, description="按组名筛选"),
    _=Depends(require_auth),
):
    r = _svc(request).GetOpenOrders(_R(group=group or ""), _Ctx())
    orders = [_proto_to_dict(o) for o in r.orders]
    return OrdersResp(ret_code=r.ret_code, ret_msg=r.ret_msg, orders=orders)


@router.get("/orders/login/{login}", response_model=OrdersResp, summary="账户订单 (GetOrdersByLogin)")
async def get_orders_by_login(
    login: int,
    request: Request,
    group: Optional[str] = Query("", description="账户所在组"),
    _=Depends(require_auth),
):
    r = _svc(request).GetOrdersByLogin(_R(login=login, group=group or ""), _Ctx())
    orders = [_proto_to_dict(o) for o in r.orders]
    return OrdersResp(ret_code=r.ret_code, ret_msg=r.ret_msg, orders=orders)


@router.get("/history/{login}", response_model=TradesResp, summary="账户历史记录 (GetHistory)")
async def get_history(
    login: int,
    request: Request,
    from_time: int = Query(0, description="起始 Unix 时间戳"),
    to_time: int = Query(0, description="结束 Unix 时间戳 (0=当前)"),
    _=Depends(require_auth),
):
    r = _svc(request).GetHistory(_R(login=login, from_time=from_time, to_time=to_time), _Ctx())
    trades = [_proto_to_dict(t) for t in r.trades]
    return TradesResp(ret_code=r.ret_code, ret_msg=r.ret_msg, trades=trades)


@router.get("/symbols/{symbol}", response_model=SymbolResp, summary="品种信息 (GetSymbol)")
async def get_symbol(symbol: str, request: Request, _=Depends(require_auth)):
    r = _svc(request).GetSymbol(_R(symbol=symbol), _Ctx())
    sym = _proto_to_dict(r.symbol) if r.ret_code == 0 else None
    return SymbolResp(ret_code=r.ret_code, ret_msg=r.ret_msg, symbol=sym)


@router.get("/symbols", response_model=SymbolsResp, summary="所有品种 (GetAllSymbols)")
async def get_all_symbols(request: Request, _=Depends(require_auth)):
    r = _svc(request).GetAllSymbols(_R(), _Ctx())
    symbols = [_proto_to_dict(s) for s in r.symbols]
    return SymbolsResp(ret_code=r.ret_code, ret_msg=r.ret_msg, symbols=symbols)


@router.get("/groups", response_model=GroupsResp, summary="账户组列表 (GetGroups)")
async def get_groups(request: Request, _=Depends(require_auth)):
    r = _svc(request).GetGroups(_R(), _Ctx())
    groups = [_proto_to_dict(g) for g in r.groups]
    return GroupsResp(ret_code=r.ret_code, ret_msg=r.ret_msg, groups=groups)


@router.get("/margin/{login}", response_model=MarginResp, summary="单账户保证金 (GetMarginLevel)")
async def get_margin_level(login: int, request: Request, _=Depends(require_auth)):
    r = _svc(request).GetMarginLevel(_R(login=login), _Ctx())
    level = _proto_to_dict(r.level) if r.ret_code == 0 else None
    return MarginResp(ret_code=r.ret_code, ret_msg=r.ret_msg, level=level)


@router.get("/margin", response_model=MarginsResp, summary="所有账户保证金 (GetAllMarginLevels)")
async def get_all_margin_levels(request: Request, _=Depends(require_auth)):
    r = _svc(request).GetAllMarginLevels(_R(), _Ctx())
    levels = [_proto_to_dict(lv) for lv in r.levels]
    return MarginsResp(ret_code=r.ret_code, ret_msg=r.ret_msg, levels=levels)


@router.get("/klines", response_model=KlinesResp, summary="K线数据 (GetKlines)")
async def get_klines(
    request: Request,
    symbol: str = Query(..., description="品种, 如 EURUSD"),
    period: int = Query(60, description="周期(分钟): 1/5/15/30/60/240/1440"),
    from_time: int = Query(0, description="起始 Unix 时间戳 (0=不限)"),
    count: int = Query(1000, description="最多条数 (最大 5000)"),
    _=Depends(require_auth),
):
    r = _svc(request).GetKlines(
        _R(symbol=symbol, period=period, from_time=from_time, count=count), _Ctx()
    )
    bars = [
        KlineItem(time=b.time, open=b.open, high=b.high, low=b.low, close=b.close, volume=b.volume)
        for b in r.bars
    ]
    return KlinesResp(ret_code=r.ret_code, ret_msg=r.ret_msg, symbol=r.symbol, period=r.period, bars=bars)
