"""MT4 交易路由 — /api/v1/trade/*

路由列表:
  POST   /api/v1/trade/orders                 下单 (PlaceOrder)
  POST   /api/v1/trade/orders/{order}/close   平仓 (CloseOrder)
  PUT    /api/v1/trade/orders/{order}         修改订单 (ModifyOrder)
  DELETE /api/v1/trade/orders/{order}         删除挂单 (DeleteOrder)
  POST   /api/v1/trade/deposit                入金 (Deposit)
  POST   /api/v1/trade/withdraw               出金 (Withdraw)
  POST   /api/v1/trade/credit-in              增加信用额度 (CreditIn)
  POST   /api/v1/trade/credit-out             减少信用额度 (CreditOut)
  POST   /api/v1/trade/close-all              批量平仓 (CloseAllOrders)
  POST   /api/v1/trade/transaction            原始交易事务 (TradeTransaction)
"""
from typing import List, Optional

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field

from http_utils import _Ctx, _R, require_auth
from services.trade_service import TradeService

router = APIRouter()


# ---------------------------------------------------------------------------
# Request / Response schemas
# ---------------------------------------------------------------------------

class PlaceOrderReq(BaseModel):
    login: int = Field(..., description="MT4 账户 login")
    cmd: int = Field(..., description="订单方向: 0=BUY 1=SELL 2=BUY_LIMIT 3=SELL_LIMIT 4=BUY_STOP 5=SELL_STOP")
    symbol: str = Field(..., description="交易品种, 如 EURUSD")
    volume: int = Field(..., description="手数 × 100, 如 1手=100")
    price: float = Field(0.0, description="开仓价格 (市价单填 0)")
    sl: float = Field(0.0, description="止损价")
    tp: float = Field(0.0, description="止盈价")
    comment: str = Field("", description="备注")
    expiration: int = Field(0, description="挂单到期 Unix 时间戳 (0=不过期)")


class CloseOrderReq(BaseModel):
    login: int = Field(..., description="账户 login")
    volume: int = Field(0, description="平仓手数 (0=全部平仓)")
    price: float = Field(0.0, description="平仓价格 (0=市价)")
    comment: str = Field("", description="备注")


class ModifyOrderReq(BaseModel):
    login: int = Field(..., description="账户 login")
    price: float = Field(0.0, description="新挂单价格 (0=不修改)")
    sl: float = Field(0.0, description="新止损")
    tp: float = Field(0.0, description="新止盈")
    expiration: int = Field(0, description="新到期时间 (0=不修改)")


class FundReq(BaseModel):
    login: int = Field(..., description="账户 login")
    amount: float = Field(..., description="金额 (正数)")
    comment: str = Field("", description="备注")


class CloseAllReq(BaseModel):
    login: int = Field(..., description="账户 login")
    symbol: str = Field("", description="指定品种 (空=所有品种)")
    cmd: int = Field(-1, description="方向过滤: -1=全部 0=BUY 1=SELL")
    price: float = Field(0.0, description="平仓参考价")
    comment: str = Field("", description="备注")


class TradeTransReq(BaseModel):
    type: int = Field(..., description="事务类型 (TT_* 常量)")
    cmd: int = Field(0, description="订单方向")
    order: int = Field(0, description="订单号")
    login: int = Field(0, description="账户 login")
    symbol: str = Field("", description="品种")
    volume: int = Field(0, description="手数×100")
    price: float = Field(0.0)
    sl: float = Field(0.0)
    tp: float = Field(0.0)
    comment: str = Field("")
    expiration: int = Field(0)
    ie_deviation: float = Field(0.0)


class OrderResp(BaseModel):
    ret_code: int
    ret_msg: str
    order: int = 0


class CloseAllResp(BaseModel):
    ret_code: int
    ret_msg: str
    total: int = 0
    closed: int = 0
    failed: int = 0
    failed_orders: List[int] = []


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

def _svc(req: Request) -> TradeService:
    return TradeService(req.app.state.pool)


@router.post("/orders", response_model=OrderResp, summary="下单 (PlaceOrder)")
async def place_order(
    body: PlaceOrderReq,
    request: Request,
    _=Depends(require_auth),
):
    r = _svc(request).PlaceOrder(_R(**body.model_dump()), _Ctx())
    return OrderResp(ret_code=r.ret_code, ret_msg=r.ret_msg, order=r.order)


@router.post("/orders/{order}/close", response_model=OrderResp, summary="平仓 (CloseOrder)")
async def close_order(
    order: int,
    body: CloseOrderReq,
    request: Request,
    _=Depends(require_auth),
):
    data = body.model_dump()
    data["order"] = order
    r = _svc(request).CloseOrder(_R(**data), _Ctx())
    return OrderResp(ret_code=r.ret_code, ret_msg=r.ret_msg, order=r.order)


@router.put("/orders/{order}", response_model=OrderResp, summary="修改订单 (ModifyOrder)")
async def modify_order(
    order: int,
    body: ModifyOrderReq,
    request: Request,
    _=Depends(require_auth),
):
    data = body.model_dump()
    data["order"] = order
    r = _svc(request).ModifyOrder(_R(**data), _Ctx())
    return OrderResp(ret_code=r.ret_code, ret_msg=r.ret_msg, order=0)


@router.delete("/orders/{order}", response_model=OrderResp, summary="删除挂单 (DeleteOrder)")
async def delete_order(
    order: int,
    request: Request,
    login: int = Query(..., description="账户 login"),
    _=Depends(require_auth),
):
    r = _svc(request).DeleteOrder(_R(order=order, login=login), _Ctx())
    return OrderResp(ret_code=r.ret_code, ret_msg=r.ret_msg, order=0)


@router.post("/deposit", response_model=OrderResp, summary="入金 (Deposit)")
async def deposit(body: FundReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).Deposit(_R(**body.model_dump()), _Ctx())
    return OrderResp(ret_code=r.ret_code, ret_msg=r.ret_msg, order=r.order)


@router.post("/withdraw", response_model=OrderResp, summary="出金 (Withdraw)")
async def withdraw(body: FundReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).Withdraw(_R(**body.model_dump()), _Ctx())
    return OrderResp(ret_code=r.ret_code, ret_msg=r.ret_msg, order=r.order)


@router.post("/credit-in", response_model=OrderResp, summary="增加信用额度 (CreditIn)")
async def credit_in(body: FundReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).CreditIn(_R(**body.model_dump()), _Ctx())
    return OrderResp(ret_code=r.ret_code, ret_msg=r.ret_msg, order=r.order)


@router.post("/credit-out", response_model=OrderResp, summary="减少信用额度 (CreditOut)")
async def credit_out(body: FundReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).CreditOut(_R(**body.model_dump()), _Ctx())
    return OrderResp(ret_code=r.ret_code, ret_msg=r.ret_msg, order=r.order)


@router.post("/close-all", response_model=CloseAllResp, summary="批量平仓 (CloseAllOrders)")
async def close_all(body: CloseAllReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).CloseAllOrders(_R(**body.model_dump()), _Ctx())
    return CloseAllResp(
        ret_code=r.ret_code,
        ret_msg=r.ret_msg,
        total=r.total,
        closed=r.closed,
        failed=r.failed,
        failed_orders=list(r.failed_orders),
    )


@router.post("/transaction", response_model=OrderResp, summary="原始交易事务 (TradeTransaction)")
async def trade_transaction(body: TradeTransReq, request: Request, _=Depends(require_auth)):
    inner = _R(**body.model_dump())

    class _Outer:
        trans = inner

    r = _svc(request).TradeTransaction(_Outer(), _Ctx())
    return OrderResp(ret_code=r.ret_code, ret_msg=r.ret_msg, order=r.order)
