"""MT5 监控路由 — /api/v1/monitoring/*

路由列表:
  GET /api/v1/monitoring/online-users      在线用户 (GetOnlineUsers)
  GET /api/v1/monitoring/health            服务健康 (HealthCheck)
  GET /api/v1/monitoring/server-time       服务器时间 (GetServerTime)
  GET /api/v1/monitoring/pool-stats        连接池统计 (GetConnectionPoolStats)
"""
from typing import Any, Dict, List

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel

from http_utils import _Ctx, _R, require_auth
from services.monitoring_service import MonitoringService

router = APIRouter()


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------

class BaseResp(BaseModel):
    ret_code: int
    ret_msg: str
    time_now: int = 0


class OnlineUsersResp(BaseResp):
    data: List[Dict[str, Any]] = []
    total: int = 0


class HealthResp(BaseResp):
    healthy: bool = False
    details: Dict[str, Any] = {}


class ServerTimeResp(BaseResp):
    server_time: int = 0


class PoolStatsResp(BaseResp):
    stats: Dict[str, Any] = {}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _proto_to_dict(msg) -> Dict[str, Any]:
    if msg is None:
        return {}
    try:
        from google.protobuf.json_format import MessageToDict
        return MessageToDict(msg, preserving_proto_field_name=True, including_default_value_fields=False)
    except Exception:
        return {}


def _svc(req: Request) -> MonitoringService:
    return MonitoringService(req.app.state.pool)


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@router.get("/online-users", response_model=OnlineUsersResp, summary="在线用户 (GetOnlineUsers)")
async def get_online_users(request: Request, _=Depends(require_auth)):
    r = _svc(request).GetOnlineUsers(_R(), _Ctx())
    inner = getattr(getattr(r, "result", None), "data", []) or []
    data = [_proto_to_dict(u) for u in inner]
    total = len(data)
    return OnlineUsersResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, data=data, total=total)


@router.get("/health", response_model=HealthResp, summary="服务健康检查 (HealthCheck)")
async def health_check(request: Request, _=Depends(require_auth)):
    r = _svc(request).HealthCheck(_R(), _Ctx())
    healthy = r.ret_code == 0
    details = _proto_to_dict(getattr(r, "result", None))
    return HealthResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, healthy=healthy, details=details)


@router.get("/server-time", response_model=ServerTimeResp, summary="获取服务器时间 (GetServerTime)")
async def get_server_time(request: Request, _=Depends(require_auth)):
    r = _svc(request).GetServerTime(_R(), _Ctx())
    server_time = getattr(getattr(r, "result", None), "server_time", 0) or 0
    return ServerTimeResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, server_time=server_time)


@router.get("/pool-stats", response_model=PoolStatsResp, summary="连接池统计 (GetConnectionPoolStats)")
async def get_pool_stats(request: Request, _=Depends(require_auth)):
    r = _svc(request).GetConnectionPoolStats(_R(), _Ctx())
    stats = _proto_to_dict(getattr(r, "result", None))
    return PoolStatsResp(ret_code=r.ret_code, ret_msg=r.ret_msg, time_now=r.time_now, stats=stats)
