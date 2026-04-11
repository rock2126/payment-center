"""MT4 经纪商处理服务 (DealerService gRPC)"""
import logging
import threading
import time
from typing import Optional, TYPE_CHECKING

import grpc
from pb2 import dealer_pb2_grpc as rpc
from pb2 import dealer_pb2 as pb
from pb2 import common_pb2 as cpb

from .base_service import BaseService
from mt4_types import (
    RequestInfo, RET_OK,
    DEAL_REQUOTE, DEAL_RESET, DEAL_DONE, DEAL_REJECT,
    decode_bytes,
)
from mt4_utils import build_request_dict, mt4_error

if TYPE_CHECKING:
    from pumping import PumpingManager

logger = logging.getLogger(__name__)


def _make_request(d: dict) -> cpb.MT4RequestInfo:
    return cpb.MT4RequestInfo(**{k: v for k, v in d.items() if hasattr(cpb.MT4RequestInfo, k)})


class DealerService(BaseService, rpc.DealerServiceServicer):
    """
    Dealer 服务使用专用连接进入 Dealing 模式。
    需要 Manager 账户具有 Dealer 权限。
    """

    def __init__(self, pool, pumping_manager: Optional["PumpingManager"] = None):
        super().__init__(pool)
        self._pumping = pumping_manager
        self._dealer_conn = None
        self._dealer_lock = threading.Lock()

    def _get_dealer_conn(self):
        """懒初始化专用经纪商连接"""
        with self._dealer_lock:
            if self._dealer_conn is None:
                cw = self._pool._create_connection()
                ret = cw.conn.dealer_switch(1)     # 进入 Dealing 模式
                if ret != RET_OK:
                    cw.conn.disconnect()
                    raise RuntimeError(f"DealerSwitch failed: {mt4_error(ret)}")
                self._dealer_conn = cw
            return self._dealer_conn

    def close(self):
        with self._dealer_lock:
            if self._dealer_conn is not None:
                try:
                    self._dealer_conn.conn.dealer_switch(0)  # 退出 Dealing 模式
                    self._dealer_conn.conn.disconnect()
                except Exception:
                    pass
                self._dealer_conn = None

    # ---- GetPendingRequest ----

    def GetPendingRequest(self, request, context):
        try:
            cw = self._get_dealer_conn()
            req_info = cw.conn.dealer_request_get()
        except Exception as e:
            return pb.GetPendingRequestResponse(ret_code=-1, ret_msg=str(e))

        if req_info is None:
            return pb.GetPendingRequestResponse(ret_code=0, ret_msg="No pending requests")

        return pb.GetPendingRequestResponse(ret_code=0, ret_msg="OK",
                                             request=_make_request(build_request_dict(req_info)))

    # ---- ConfirmRequest ----

    def ConfirmRequest(self, request, context):
        """确认客户请求（成交指令）"""
        try:
            cw = self._get_dealer_conn()
            ret = cw.conn.dealer_send(
                request.id,
                request.price,
                request.volume,
            )
        except Exception as e:
            return pb.ConfirmRequestResponse(ret_code=-1, ret_msg=str(e))

        if ret != RET_OK:
            return pb.ConfirmRequestResponse(ret_code=ret, ret_msg=mt4_error(ret))

        return pb.ConfirmRequestResponse(ret_code=0, ret_msg="OK")

    # ---- RejectRequest ----

    def RejectRequest(self, request, context):
        try:
            cw = self._get_dealer_conn()
            ret = cw.conn.dealer_reject(request.id)
        except Exception as e:
            return pb.RejectRequestResponse(ret_code=-1, ret_msg=str(e))

        if ret != RET_OK:
            return pb.RejectRequestResponse(ret_code=ret, ret_msg=mt4_error(ret))

        return pb.RejectRequestResponse(ret_code=0, ret_msg="OK")

    # ---- ResetRequest ----

    def ResetRequest(self, request, context):
        """重置请求状态（重新排队）"""
        try:
            cw = self._get_dealer_conn()
            ret = cw.conn.dealer_reset(request.id)
        except Exception as e:
            return pb.ResetRequestResponse(ret_code=-1, ret_msg=str(e))

        if ret != RET_OK:
            return pb.ResetRequestResponse(ret_code=ret, ret_msg=mt4_error(ret))

        return pb.ResetRequestResponse(ret_code=0, ret_msg="OK")

    # ---- StreamRequests ----

    def StreamRequests(self, request, context):
        """通过 Pumping 流推送经纪商请求事件"""
        if self._pumping is None:
            context.set_code(grpc.StatusCode.UNAVAILABLE)
            context.set_details("Pumping not enabled")
            return

        from pumping import EventType
        for event in self._pumping.subscribe([EventType.DEALER_REQUEST]):
            if not context.is_active():
                break

            if event.data is None:
                continue

            info = _make_request(build_request_dict(event.data))
            yield pb.StreamRequestsEvent(
                request=info,
                trans_type=event.trans_type,
                timestamp=event.timestamp,
            )
