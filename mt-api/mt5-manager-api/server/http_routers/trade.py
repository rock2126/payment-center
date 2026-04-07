"""MT5 交易路由 — /api/v1/trade/*

路由列表:
  POST   /api/v1/trade/orders                   下单 (SendOrder)
  POST   /api/v1/trade/positions/{pos}/close     平仓 (ClosePosition)
  DELETE /api/v1/trade/orders/{order_id}         删除挂单 (DeleteOrder)
  PUT    /api/v1/trade/orders/{order_id}         修改挂单 (UpdateOrder)
  POST   /api/v1/trade/deposit                   入金 (Deposit)
  POST   /api/v1/trade/withdraw                  出金 (Withdraw)
  POST   /api/v1/trade/credit-deposit            信用增加 (CreditDeposit)
  POST   /api/v1/trade/credit-withdraw           信用减少 (CreditWithdraw)
"""
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field

from http_utils import _Ctx, _R, require_auth
from services.trade_service import TradeService

router = APIRouter()


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------

class SendOrderReq(BaseModel):
    login: int = Field(..., description="MT5 账户 login")
    symbol: str = Field(..., description="交易品种, 如 EURUSD")
    volume: float = Field(..., description="手数, 如 0.01")
    type: str = Field(..., description="订单类型: buy/sell/buy_limit/sell_limit/buy_stop/sell_stop")
    price: float = Field(0.0, description="价格 (市价单填 0)")
    sl: float = Field(0.0, description="止损价")
    tp: float = Field(0.0, description="止盈价")
    comment: str = Field("", description="备注")
    expiration: str = Field("", description="挂单到期时间 ISO8601 格式, 如 2026-01-01T00:00:00Z")


class ClosePositionReq(BaseModel):
    login: int = Field(..., description="账户 login")
    volume: float = Field(0.0, description="平仓手数 (0=全部平仓)")


class UpdateOrderReq(BaseModel):
    login: int = Field(..., description="账户 login")
    price: float = Field(0.0, description="新挂单价格 (0=不修改)")
    sl: float = Field(0.0, description="新止损")
    tp: float = Field(0.0, description="新止盈")
    expiration: str = Field("", description="新到期时间 ISO8601")


class FundReq(BaseModel):
    login: int = Field(..., description="账户 login")
    amount: float = Field(..., description="金额 (正数)")
    comment: str = Field("", description="备注 (建议填写唯一值实现幂等)")
    enable_trading: bool = Field(False, description="入金后自动开启交易权限 (仅 Deposit 有效)")


class BaseResp(BaseModel):
    ret_code: int
    ret_msg: str
    time_now: int = 0


class SendOrderResp(BaseResp):
    order_id: int = 0


class ClosePositionResp(BaseResp):
    order_id: int = 0
    close_price: float = 0.0
    profit: float = 0.0


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

def _svc(req: Request) -> TradeService:
    return TradeService(req.app.state.pool, req.app.state.cache)


@router.post("/orders", response_model=SendOrderResp, summary="下单 (SendOrder)")
async def send_order(body: SendOrderReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).SendOrder(_R(**body.model_dump()), _Ctx())
    order_id = getattr(getattr(r, "result", None), "order_id", 0) or 0
    return SendOrderResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, order_id=order_id)


@router.post("/positions/{position}/close", response_model=ClosePositionResp, summary="平仓 (ClosePosition)")
async def close_position(
    position: int,
    body: ClosePositionReq,
    request: Request,
    _=Depends(require_auth),
):
    data = body.model_dump()
    data["position"] = position
    r = _svc(request).ClosePosition(_R(**data), _Ctx())
    result = getattr(r, "result", None)
    return ClosePositionResp(
        ret_code=r.ret_code,
        ret_msg=r.ret_msg,
        time_now=r.time_now,
        order_id=getattr(result, "order_id", 0) or 0,
        close_price=getattr(result, "close_price", 0.0) or 0.0,
        profit=getattr(result, "profit", 0.0) or 0.0,
    )


@router.delete("/orders/{order_id}", response_model=BaseResp, summary="删除挂单 (DeleteOrder)")
async def delete_order(
    order_id: int,
    request: Request,
    login: int = Query(0, description="账户 login (可选，用于缓存失效)"),
    _=Depends(require_auth),
):
    r = _svc(request).DeleteOrder(_R(order_id=order_id, login=login), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now)


@router.put("/orders/{order_id}", response_model=BaseResp, summary="修改挂单 (UpdateOrder)")
async def update_order(
    order_id: int,
    body: UpdateOrderReq,
    request: Request,
    _=Depends(require_auth),
):
    data = body.model_dump()
    data["order_id"] = order_id
    r = _svc(request).UpdateOrder(_R(**data), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now)


@router.post("/deposit", response_model=BaseResp, summary="入金 (Deposit)")
async def deposit(body: FundReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).Deposit(_R(**body.model_dump()), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now)


@router.post("/withdraw", response_model=BaseResp, summary="出金 (Withdraw)")
async def withdraw(body: FundReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).Withdraw(_R(**body.model_dump()), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now)


@router.post("/credit-deposit", response_model=BaseResp, summary="信用增加 (CreditDeposit)")
async def credit_deposit(body: FundReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).CreditDeposit(_R(**body.model_dump()), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now)


@router.post("/credit-withdraw", response_model=BaseResp, summary="信用减少 (CreditWithdraw)")
async def credit_withdraw(body: FundReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).CreditWithdraw(_R(**body.model_dump()), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now)
