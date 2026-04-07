"""MT4 管理路由 — /api/v1/admin/*

路由列表:
  POST   /api/v1/admin/users                      创建账户 (CreateUser)
  PUT    /api/v1/admin/users/{login}               更新账户 (UpdateUser)
  DELETE /api/v1/admin/users/{login}               禁用账户 (DeleteUser)
  POST   /api/v1/admin/users/{login}/password      设置密码 (SetPassword)
  DELETE /api/v1/admin/orders/{ticket}             删除订单 (AdmDeleteOrder)
  PUT    /api/v1/admin/orders/{ticket}             修改订单 (AdmModifyOrder)
  GET    /api/v1/admin/users/{login}/balance       余额核查 (CheckBalance)
  POST   /api/v1/admin/users/{login}/balance-fix   余额修正 (FixBalance)
"""
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from http_utils import _Ctx, _R, require_auth
from services.admin_service import AdminService

router = APIRouter()


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------

class CreateUserReq(BaseModel):
    name: str = Field("", description="客户名称")
    group: str = Field("", description="所属组")
    password: str = Field("", description="登录密码")
    email: str = Field("", description="邮箱")
    phone: str = Field("", description="电话")
    address: str = Field("", description="地址")
    city: str = Field("", description="城市")
    country: str = Field("", description="国家")
    state: str = Field("", description="省/州")
    zipcode: str = Field("", description="邮编")
    leverage: int = Field(0, description="杠杆 (0=使用组默认)")
    enable: Optional[bool] = Field(None, description="是否启用")
    enable_change_password: Optional[bool] = Field(None)
    enable_read_only: Optional[bool] = Field(None, description="是否只读账户")
    comment: str = Field("", description="备注")


class UpdateUserReq(BaseModel):
    name: str = Field("", description="客户名称 (空=不修改)")
    group: str = Field("", description="所属组 (空=不修改)")
    email: str = Field("", description="邮箱 (空=不修改)")
    phone: str = Field("", description="电话 (空=不修改)")
    address: str = Field("", description="地址 (空=不修改)")
    city: str = Field("", description="城市 (空=不修改)")
    country: str = Field("", description="国家 (空=不修改)")
    state: str = Field("", description="省/州 (空=不修改)")
    zipcode: str = Field("", description="邮编 (空=不修改)")
    leverage: int = Field(0, description="杠杆 (0=不修改)")
    enable: Optional[bool] = Field(None, description="启用/禁用 (None=不修改)")
    enable_change_password: Optional[bool] = Field(None)
    enable_read_only: Optional[bool] = Field(None)
    comment: str = Field("", description="备注 (空=不修改)")


class SetPasswordReq(BaseModel):
    password: str = Field(..., description="新密码")
    change_investor: bool = Field(False, description="True=修改只读密码, False=修改主密码")


class AdmModifyOrderReq(BaseModel):
    open_price: Optional[float] = Field(None, description="修改开仓价 (None=不修改)")
    sl: Optional[float] = Field(None, description="修改止损 (None=不修改)")
    tp: Optional[float] = Field(None, description="修改止盈 (None=不修改)")
    close_price: Optional[float] = Field(None, description="修改平仓价 (None=不修改)")
    profit: Optional[float] = Field(None, description="修改浮动盈亏 (None=不修改)")
    swap: Optional[float] = Field(None, description="修改隔夜费 (None=不修改)")
    commission: Optional[float] = Field(None, description="修改手续费 (None=不修改)")
    comment: str = Field("", description="备注 (空=不修改)")


class FixBalanceReq(BaseModel):
    amount: float = Field(..., description="调整金额 (正=入金 负=出金)")
    comment: str = Field("", description="备注")


class BaseResp(BaseModel):
    ret_code: int
    ret_msg: str


class CreateUserResp(BaseResp):
    login: int = 0


class CheckBalanceResp(BaseResp):
    balance: float = 0.0


class FixBalanceResp(BaseResp):
    order: int = 0


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

def _svc(req: Request) -> AdminService:
    return AdminService(req.app.state.pool)


@router.post("/users", response_model=CreateUserResp, summary="创建账户 (CreateUser)")
async def create_user(body: CreateUserReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).CreateUser(_R(**body.model_dump()), _Ctx())
    return CreateUserResp(ret_code=r.ret_code, ret_msg=r.ret_msg, login=r.login)


@router.put("/users/{login}", response_model=BaseResp, summary="更新账户 (UpdateUser)")
async def update_user(login: int, body: UpdateUserReq, request: Request, _=Depends(require_auth)):
    data = body.model_dump()
    data["login"] = login
    r = _svc(request).UpdateUser(_R(**data), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg)


@router.delete("/users/{login}", response_model=BaseResp, summary="禁用账户 (DeleteUser — MT4 不支持真正删除)")
async def delete_user(login: int, request: Request, _=Depends(require_auth)):
    r = _svc(request).DeleteUser(_R(login=login), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg)


@router.post("/users/{login}/password", response_model=BaseResp, summary="设置密码 (SetPassword)")
async def set_password(login: int, body: SetPasswordReq, request: Request, _=Depends(require_auth)):
    data = body.model_dump()
    data["login"] = login
    r = _svc(request).SetPassword(_R(**data), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg)


@router.delete("/orders/{ticket}", response_model=BaseResp, summary="管理员删除订单 (AdmDeleteOrder)")
async def adm_delete_order(ticket: int, request: Request, _=Depends(require_auth)):
    r = _svc(request).AdmDeleteOrder(_R(order=ticket), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg)


@router.put("/orders/{ticket}", response_model=BaseResp, summary="管理员修改订单 (AdmModifyOrder)")
async def adm_modify_order(
    ticket: int,
    body: AdmModifyOrderReq,
    request: Request,
    _=Depends(require_auth),
):
    data = body.model_dump()
    data["order"] = ticket
    r = _svc(request).AdmModifyOrder(_R(**data), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg)


@router.get("/users/{login}/balance", response_model=CheckBalanceResp, summary="余额核查 (CheckBalance)")
async def check_balance(login: int, request: Request, _=Depends(require_auth)):
    r = _svc(request).CheckBalance(_R(login=login), _Ctx())
    return CheckBalanceResp(ret_code=r.ret_code, ret_msg=r.ret_msg, balance=r.balance)


@router.post("/users/{login}/balance-fix", response_model=FixBalanceResp, summary="余额修正 (FixBalance)")
async def fix_balance(login: int, body: FixBalanceReq, request: Request, _=Depends(require_auth)):
    data = body.model_dump()
    data["login"] = login
    r = _svc(request).FixBalance(_R(**data), _Ctx())
    return FixBalanceResp(ret_code=r.ret_code, ret_msg=r.ret_msg, order=r.order)
