"""MT4 经纪商路由 — /api/v1/dealer/*

路由列表:
  GET  /api/v1/dealer/requests          获取待处理请求 (GetPendingRequest)
  POST /api/v1/dealer/requests/confirm  确认请求 (ConfirmRequest)
  POST /api/v1/dealer/requests/reject   拒绝请求 (RejectRequest)
  POST /api/v1/dealer/requests/reset    重置请求 (ResetRequest)

注意: StreamRequests (服务端流) 不适合 HTTP REST，建议使用 WebSocket 或 gRPC。
"""
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from http_utils import _Ctx, _R, require_auth
from services.dealer_service import DealerService

router = APIRouter()


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------

class ConfirmReq(BaseModel):
    request_id: int = Field(..., description="请求 ID")
    price: float = Field(..., description="确认价格")
    volume: int = Field(0, description="成交手数 (0=原始)")


class RejectReq(BaseModel):
    request_id: int = Field(..., description="请求 ID")
    comment: str = Field("", description="拒绝原因")


class ResetReq(BaseModel):
    request_id: int = Field(..., description="请求 ID")


class BaseResp(BaseModel):
    ret_code: int
    ret_msg: str


class PendingResp(BaseResp):
    request: Optional[Dict[str, Any]] = None


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

def _svc(req: Request) -> DealerService:
    return DealerService(req.app.state.pool, req.app.state.pumping)


@router.get("/requests", response_model=PendingResp, summary="获取待处理请求 (GetPendingRequest)")
async def get_pending_request(request: Request, _=Depends(require_auth)):
    r = _svc(request).GetPendingRequest(_R(), _Ctx())
    req_data = None
    if r.ret_code == 0 and r.HasField("request"):
        try:
            from google.protobuf.json_format import MessageToDict
            req_data = MessageToDict(r.request, preserving_proto_field_name=True)
        except Exception:
            req_data = {}
    return PendingResp(ret_code=r.ret_code, ret_msg=r.ret_msg, request=req_data)


@router.post("/requests/confirm", response_model=BaseResp, summary="确认请求 (ConfirmRequest)")
async def confirm_request(body: ConfirmReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).ConfirmRequest(_R(**body.model_dump()), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg)


@router.post("/requests/reject", response_model=BaseResp, summary="拒绝请求 (RejectRequest)")
async def reject_request(body: RejectReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).RejectRequest(_R(**body.model_dump()), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg)


@router.post("/requests/reset", response_model=BaseResp, summary="重置请求 (ResetRequest)")
async def reset_request(body: ResetReq, request: Request, _=Depends(require_auth)):
    r = _svc(request).ResetRequest(_R(**body.model_dump()), _Ctx())
    return BaseResp(ret_code=r.ret_code, ret_msg=r.ret_msg)
