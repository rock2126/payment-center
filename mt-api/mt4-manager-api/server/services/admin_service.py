"""MT4 管理服务 (AdminService gRPC)"""
import logging
import time as _time

import grpc
from pb2 import admin_pb2_grpc as rpc
from pb2 import admin_pb2 as pb
from pb2 import common_pb2 as cpb

from .base_service import BaseService
from mt4_types import (
    UserRecord, TradeRecord, RET_OK,
    OP_BALANCE, OP_CREDIT,
    TT_BR_BALANCE, TT_BR_CREDIT,
    encode_str, decode_bytes,
)
from mt4_utils import mt4_error, SUCCESS, build_user_dict, build_trade_dict

logger = logging.getLogger(__name__)


def _fill_user_record(record: UserRecord, req) -> None:
    """从请求对象填充 UserRecord 字段"""
    if getattr(req, "login", 0):
        record.login = req.login
    if getattr(req, "name", ""):
        encode_str(req.name, record.name, len(record.name))
    if getattr(req, "group", ""):
        encode_str(req.group, record.group, len(record.group))
    if getattr(req, "email", ""):
        encode_str(req.email, record.email, len(record.email))
    if getattr(req, "phone", ""):
        encode_str(req.phone, record.phone, len(record.phone))
    if getattr(req, "address", ""):
        encode_str(req.address, record.address, len(record.address))
    if getattr(req, "city", ""):
        encode_str(req.city, record.city, len(record.city))
    if getattr(req, "country", ""):
        encode_str(req.country, record.country, len(record.country))
    if getattr(req, "leverage", 0):
        record.leverage = req.leverage
    if getattr(req, "enable", None) is not None:
        record.enable = 1 if req.enable else 0
    if getattr(req, "enable_change_password", None) is not None:
        record.enable_change_password = 1 if req.enable_change_password else 0
    if getattr(req, "enable_read_only", None) is not None:
        record.enable_read_only = 1 if req.enable_read_only else 0
    if getattr(req, "comment", ""):
        encode_str(req.comment, record.comment, len(record.comment))
    if getattr(req, "zipcode", ""):
        encode_str(req.zipcode, record.zipcode, len(record.zipcode))
    if getattr(req, "state", ""):
        encode_str(req.state, record.state, len(record.state))


class AdminService(BaseService, rpc.AdminServiceServicer):

    # ---- CreateUser ----

    def CreateUser(self, request, context):
        record = UserRecord()
        _fill_user_record(record, request)
        if request.password:
            encode_str(request.password, record.password, len(record.password))

        try:
            with self._pool.get_connection() as cw:
                ret = cw.conn.user_record_new(record)
        except Exception as e:
            return pb.CreateUserResponse(ret_code=-1, ret_msg=str(e))

        if ret != RET_OK:
            return pb.CreateUserResponse(ret_code=ret, ret_msg=mt4_error(ret))

        # 新建用户后 record.login 被服务端填充
        return pb.CreateUserResponse(ret_code=0, ret_msg="OK", login=record.login)

    # ---- UpdateUser ----

    def UpdateUser(self, request, context):
        # 先取出当前用户记录，再合并修改
        try:
            with self._pool.get_connection() as cw:
                records = cw.conn.user_records_request([request.login])
                if not records:
                    return pb.UpdateUserResponse(ret_code=13, ret_msg="User not found")
                record = records[0]
                _fill_user_record(record, request)
                ret = cw.conn.user_record_update(record)
        except Exception as e:
            return pb.UpdateUserResponse(ret_code=-1, ret_msg=str(e))

        if ret != RET_OK:
            return pb.UpdateUserResponse(ret_code=ret, ret_msg=mt4_error(ret))

        return pb.UpdateUserResponse(ret_code=0, ret_msg="OK")

    # ---- DeleteUser ----

    def DeleteUser(self, request, context):
        """MT4 不支持直接删除用户账户; 可以禁用账户作为替代"""
        context.set_code(grpc.StatusCode.UNIMPLEMENTED)
        context.set_details(
            "MT4 Manager API does not support deleting user accounts. "
            "Use UpdateUser with enable=false to disable."
        )
        return pb.DeleteUserResponse(ret_code=4, ret_msg="Not supported")

    # ---- SetPassword ----

    def SetPassword(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                ret = cw.conn.user_password_set(
                    request.login,
                    request.password,
                    request.change_investor,
                )
        except Exception as e:
            return pb.SetPasswordResponse(ret_code=-1, ret_msg=str(e))

        if ret != RET_OK:
            return pb.SetPasswordResponse(ret_code=ret, ret_msg=mt4_error(ret))

        return pb.SetPasswordResponse(ret_code=0, ret_msg="OK")

    # ---- AdmDeleteOrder ----

    def AdmDeleteOrder(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                ret = cw.conn.adm_trades_delete(request.order)
        except Exception as e:
            return pb.AdmDeleteOrderResponse(ret_code=-1, ret_msg=str(e))

        if ret != RET_OK:
            return pb.AdmDeleteOrderResponse(ret_code=ret, ret_msg=mt4_error(ret))

        return pb.AdmDeleteOrderResponse(ret_code=0, ret_msg="OK")

    # ---- AdmModifyOrder ----

    def AdmModifyOrder(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                ret, _ = cw.conn.adm_trade_record_modify(
                    request.order,
                    open_price=request.open_price if request.HasField("open_price") else None,
                    sl=request.sl if request.HasField("sl") else None,
                    tp=request.tp if request.HasField("tp") else None,
                    close_price=request.close_price if request.HasField("close_price") else None,
                    profit=request.profit if request.HasField("profit") else None,
                    swap=request.swap if request.HasField("swap") else None,
                    commission=request.commission if request.HasField("commission") else None,
                    comment=request.comment or None,
                )
        except Exception as e:
            return pb.AdmModifyOrderResponse(ret_code=-1, ret_msg=str(e))

        if ret != RET_OK:
            return pb.AdmModifyOrderResponse(ret_code=ret, ret_msg=mt4_error(ret))

        return pb.AdmModifyOrderResponse(ret_code=0, ret_msg="OK")

    # ---- CheckBalance ----

    def CheckBalance(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                amount = cw.conn.adm_balance_check(request.login)
        except Exception as e:
            return pb.CheckBalanceResponse(ret_code=-1, ret_msg=str(e))

        if amount is None:
            return pb.CheckBalanceResponse(ret_code=13, ret_msg="User not found")

        return pb.CheckBalanceResponse(ret_code=0, ret_msg="OK", balance=amount)

    # ---- FixBalance ----

    def FixBalance(self, request, context):
        """
        通过 TradeTransaction(TT_BR_BALANCE) 做入金/出金操作
        正数表示入金，负数表示出金
        """
        from mt4_types import TradeTransInfo, TT_BR_BALANCE, OP_BALANCE
        trans = TradeTransInfo()
        trans.type = TT_BR_BALANCE
        trans.cmd = OP_BALANCE
        trans.orderby = request.login   # TradeTransInfo 使用 orderby 字段存储账户号
        trans.price = request.amount   # MT4 用 price 字段存金额
        if request.comment:
            encode_str(request.comment, trans.comment, len(trans.comment))

        try:
            with self._pool.get_connection() as cw:
                ret, ticket = cw.conn.trade_transaction(trans)
        except Exception as e:
            return pb.FixBalanceResponse(ret_code=-1, ret_msg=str(e))

        if ret != RET_OK:
            return pb.FixBalanceResponse(ret_code=ret, ret_msg=mt4_error(ret))

        return pb.FixBalanceResponse(ret_code=0, ret_msg="OK", order=ticket)
