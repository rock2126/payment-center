"""MT5 查询路由 — /api/v1/query/*

路由列表:
  GET  /api/v1/query/users/{login}             用户信息 (GetUser)
  GET  /api/v1/query/users                     按组查询用户 (GetUsersFromGroup)
  GET  /api/v1/query/users/total               用户总数 (GetUsersTotal)
  GET  /api/v1/query/accounts/{login}          账户资金信息 (GetAccount)
  GET  /api/v1/query/accounts                  所有账户 (GetAllAccounts)
  GET  /api/v1/query/positions/{login}         账户持仓 (GetPositions)
  GET  /api/v1/query/deals/{login}             交易历史 (GetDeals)
  GET  /api/v1/query/orders/{login}            所有挂单 (GetAllOrders)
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
    if msg is None:
        return {}
    try:
        from google.protobuf.json_format import MessageToDict
        return MessageToDict(msg, preserving_proto_field_name=True, including_default_value_fields=False)
    except Exception:
        try:
            return {f: getattr(msg, f) for f in msg.DESCRIPTOR.fields_by_name}
        except Exception:
            return {}


class BaseResp(BaseModel):
    ret_code: int
    ret_msg: str
    time_now: int = 0


class UserResp(BaseResp):
    result: Optional[Dict[str, Any]] = None


class UsersResp(BaseResp):
    data: List[Dict[str, Any]] = []


class TotalResp(BaseResp):
    total: int = 0


class AccountResp(BaseResp):
    result: Optional[Dict[str, Any]] = None


class AccountsResp(BaseResp):
    data: List[Dict[str, Any]] = []


class PositionsResp(BaseResp):
    data: List[Dict[str, Any]] = []


class DealsResp(BaseResp):
    data: List[Dict[str, Any]] = []


class OrdersResp(BaseResp):
    data: List[Dict[str, Any]] = []


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

def _svc(req: Request) -> QueryService:
    return QueryService(req.app.state.pool, req.app.state.cache)


@router.get("/users/total", response_model=TotalResp, summary="用户总数 (GetUsersTotal)")
async def get_users_total(request: Request, _=Depends(require_auth)):
    r = _svc(request).GetUsersTotal(_R(), _Ctx())
    total = getattr(getattr(r, "result", None), "total", 0) or 0
    return TotalResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, total=total)


@router.get("/users", response_model=UsersResp, summary="按组查询用户 (GetUsersFromGroup)")
async def get_users_from_group(
    request: Request,
    group: str = Query("", description="组名 (空=获取所有组用户)"),
    _=Depends(require_auth),
):
    r = _svc(request).GetUsersFromGroup(_R(group=group), _Ctx())
    inner = getattr(getattr(r, "result", None), "data", []) or []
    data = [_proto_to_dict(u) for u in inner]
    return UsersResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, data=data)


@router.get("/users/{login}", response_model=UserResp, summary="用户信息 (GetUser)")
async def get_user(login: int, request: Request, _=Depends(require_auth)):
    r = _svc(request).GetUser(_R(login=login), _Ctx())
    result = _proto_to_dict(getattr(r, "result", None)) if r.ret_code == 0 else None
    return UserResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, result=result)


@router.get("/accounts/{login}", response_model=AccountResp, summary="账户资金信息 (GetAccount)")
async def get_account(login: int, request: Request, _=Depends(require_auth)):
    r = _svc(request).GetAccount(_R(login=login), _Ctx())
    result = _proto_to_dict(getattr(r, "result", None)) if r.ret_code == 0 else None
    return AccountResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, result=result)


@router.get("/accounts", response_model=AccountsResp, summary="所有账户资金信息 (GetAllAccounts)")
async def get_all_accounts(
    request: Request,
    group: str = Query("", description="组名过滤"),
    _=Depends(require_auth),
):
    r = _svc(request).GetAllAccounts(_R(group=group), _Ctx())
    inner = getattr(getattr(r, "result", None), "data", []) or []
    data = [_proto_to_dict(a) for a in inner]
    return AccountsResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, data=data)


@router.get("/positions/{login}", response_model=PositionsResp, summary="账户持仓 (GetPositions)")
async def get_positions(login: int, request: Request, _=Depends(require_auth)):
    r = _svc(request).GetPositions(_R(login=login), _Ctx())
    inner = getattr(getattr(r, "result", None), "data", []) or []
    data = [_proto_to_dict(p) for p in inner]
    return PositionsResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, data=data)


@router.get("/deals/{login}", response_model=DealsResp, summary="交易历史 (GetDeals)")
async def get_deals(
    login: int,
    request: Request,
    from_time: int = Query(0, description="起始 Unix 时间戳"),
    to_time: int = Query(0, description="结束 Unix 时间戳 (0=当前)"),
    _=Depends(require_auth),
):
    r = _svc(request).GetDeals(_R(login=login, from_time=from_time, to_time=to_time), _Ctx())
    inner = getattr(getattr(r, "result", None), "data", []) or []
    data = [_proto_to_dict(d) for d in inner]
    return DealsResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, data=data)


@router.get("/orders/{login}", response_model=OrdersResp, summary="所有挂单 (GetAllOrders)")
async def get_all_orders(
    login: int,
    request: Request,
    group: str = Query("", description="账户所在组"),
    _=Depends(require_auth),
):
    r = _svc(request).GetAllOrders(_R(login=login, group=group), _Ctx())
    inner = getattr(getattr(r, "result", None), "data", []) or []
    data = [_proto_to_dict(o) for o in inner]
    return OrdersResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, data=data)
