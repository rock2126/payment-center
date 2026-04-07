"""MT4 交易服务 (TradeService gRPC)

实现接口:
  PlaceOrder      → TradeTransaction(TT_ORDER_OPEN / TT_ORDER_PENDING)
  CloseOrder      → TradeTransaction(TT_ORDER_CLOSE)
  ModifyOrder     → TradeTransaction(TT_ORDER_MODIFY)
  DeleteOrder     → TradeTransaction(TT_ORDER_DELETE)
  Deposit/Withdraw→ TradeTransaction(TT_BR_BALANCE)
  CreditIn/Out    → TradeTransaction(TT_BR_CREDIT)
  TradeTransaction→ 直接调用
"""
import ctypes
import logging
import time
from typing import Optional

import grpc
from pb2 import trade_pb2_grpc as rpc
from pb2 import trade_pb2 as pb

from .base_service import BaseService, with_pool_connection
from mt4_types import (
    TradeTransInfo,
    OP_BUY, OP_SELL, OP_BUY_LIMIT, OP_SELL_LIMIT, OP_BUY_STOP, OP_SELL_STOP,
    OP_BALANCE, OP_CREDIT,
    TT_ORDER_OPEN, TT_ORDER_PENDING, TT_ORDER_CLOSE, TT_ORDER_DELETE,
    TT_ORDER_MODIFY, TT_BR_BALANCE, TT_BR_CREDIT,
    RET_OK, encode_str,
)
from mt4_utils import mt4_error, get_current_timestamp

logger = logging.getLogger(__name__)


def _build_trans(
    tt_type: int,
    cmd: int = 0,
    order: int = 0,
    login: int = 0,
    symbol: str = "",
    volume: int = 0,
    price: float = 0.0,
    sl: float = 0.0,
    tp: float = 0.0,
    comment: str = "",
    expiration: int = 0,
    ie_deviation: float = 0.0,
) -> TradeTransInfo:
    trans = TradeTransInfo()
    trans.type         = tt_type
    trans.cmd          = cmd
    trans.order        = order
    trans.login        = login
    if symbol:
        trans.symbol   = encode_str(symbol, 12)
    trans.volume       = volume
    trans.price        = price
    trans.sl           = sl
    trans.tp           = tp
    trans.ie_deviation = ie_deviation
    trans.expiration   = expiration
    if comment:
        trans.comment  = encode_str(comment, 32)
    return trans


class TradeService(BaseService, rpc.TradeServiceServicer):

    # ---- PlaceOrder ----

    def PlaceOrder(self, request, context):
        cmd = request.cmd
        # 市价单: TT_ORDER_OPEN, 挂单: TT_ORDER_PENDING
        tt_type = TT_ORDER_PENDING if cmd in (OP_BUY_LIMIT, OP_SELL_LIMIT, OP_BUY_STOP, OP_SELL_STOP) else TT_ORDER_OPEN

        trans = _build_trans(
            tt_type=tt_type,
            cmd=cmd,
            login=request.login,
            symbol=request.symbol,
            volume=request.volume,
            price=request.price,
            sl=request.sl,
            tp=request.tp,
            comment=request.comment,
            expiration=request.expiration,
        )

        try:
            with self._pool.get_connection() as cw:
                ret, ticket = cw.conn.trade_transaction(trans)
        except Exception as e:
            logger.error("PlaceOrder error: %s", e)
            return pb.PlaceOrderResponse(ret_code=-1, ret_msg=str(e))

        msg = mt4_error(ret) if ret != RET_OK else "OK"
        return pb.PlaceOrderResponse(ret_code=ret, ret_msg=msg, order=ticket)

    # ---- CloseOrder ----

    def CloseOrder(self, request, context):
        trans = _build_trans(
            tt_type=TT_ORDER_CLOSE,
            login=request.login,
            order=request.order,
            volume=request.volume,
            price=request.price,
            comment=request.comment,
        )
        try:
            with self._pool.get_connection() as cw:
                ret, ticket = cw.conn.trade_transaction(trans)
        except Exception as e:
            return pb.CloseOrderResponse(ret_code=-1, ret_msg=str(e))

        msg = "OK" if ret == RET_OK else mt4_error(ret)
        return pb.CloseOrderResponse(ret_code=ret, ret_msg=msg, order=ticket)

    # ---- ModifyOrder ----

    def ModifyOrder(self, request, context):
        # 先获取原订单确定 cmd
        try:
            with self._pool.get_connection() as cw:
                existing = cw.conn.trade_record_get(request.order)
        except Exception as e:
            return pb.ModifyOrderResponse(ret_code=-1, ret_msg=str(e))

        if existing is None:
            return pb.ModifyOrderResponse(ret_code=13, ret_msg="Order not found")

        trans = _build_trans(
            tt_type=TT_ORDER_MODIFY,
            cmd=existing.cmd,
            login=request.login,
            order=request.order,
            symbol=trans_symbol_from_order(existing),
            price=request.price or existing.open_price,
            sl=request.sl,
            tp=request.tp,
            expiration=request.expiration,
        )
        try:
            with self._pool.get_connection() as cw:
                ret, _ = cw.conn.trade_transaction(trans)
        except Exception as e:
            return pb.ModifyOrderResponse(ret_code=-1, ret_msg=str(e))

        return pb.ModifyOrderResponse(ret_code=ret, ret_msg="OK" if ret == RET_OK else mt4_error(ret))

    # ---- DeleteOrder ----

    def DeleteOrder(self, request, context):
        try:
            with self._pool.get_connection() as cw:
                existing = cw.conn.trade_record_get(request.order)
        except Exception as e:
            return pb.DeleteOrderResponse(ret_code=-1, ret_msg=str(e))

        if existing is None:
            return pb.DeleteOrderResponse(ret_code=13, ret_msg="Order not found")

        trans = _build_trans(
            tt_type=TT_ORDER_DELETE,
            cmd=existing.cmd,
            login=request.login,
            order=request.order,
            symbol=trans_symbol_from_order(existing),
        )
        try:
            with self._pool.get_connection() as cw:
                ret, _ = cw.conn.trade_transaction(trans)
        except Exception as e:
            return pb.DeleteOrderResponse(ret_code=-1, ret_msg=str(e))

        return pb.DeleteOrderResponse(ret_code=ret, ret_msg="OK" if ret == RET_OK else mt4_error(ret))

    # ---- Deposit ----

    def Deposit(self, request, context):
        trans = _build_trans(
            tt_type=TT_BR_BALANCE,
            cmd=OP_BALANCE,
            login=request.login,
            price=request.amount,  # 金额放 price 字段
            comment=request.comment,
        )
        try:
            with self._pool.get_connection() as cw:
                ret, ticket = cw.conn.trade_transaction(trans)
        except Exception as e:
            return pb.DepositResponse(ret_code=-1, ret_msg=str(e))
        return pb.DepositResponse(ret_code=ret, ret_msg="OK" if ret == RET_OK else mt4_error(ret), order=ticket)

    # ---- Withdraw ----

    def Withdraw(self, request, context):
        trans = _build_trans(
            tt_type=TT_BR_BALANCE,
            cmd=OP_BALANCE,
            login=request.login,
            price=-abs(request.amount),  # 负数表示出金
            comment=request.comment,
        )
        try:
            with self._pool.get_connection() as cw:
                ret, ticket = cw.conn.trade_transaction(trans)
        except Exception as e:
            return pb.WithdrawResponse(ret_code=-1, ret_msg=str(e))
        return pb.WithdrawResponse(ret_code=ret, ret_msg="OK" if ret == RET_OK else mt4_error(ret), order=ticket)

    # ---- CreditIn ----

    def CreditIn(self, request, context):
        trans = _build_trans(
            tt_type=TT_BR_CREDIT,
            cmd=OP_CREDIT,
            login=request.login,
            price=request.amount,
            comment=request.comment,
        )
        try:
            with self._pool.get_connection() as cw:
                ret, ticket = cw.conn.trade_transaction(trans)
        except Exception as e:
            return pb.CreditInResponse(ret_code=-1, ret_msg=str(e))
        return pb.CreditInResponse(ret_code=ret, ret_msg="OK" if ret == RET_OK else mt4_error(ret), order=ticket)

    # ---- CreditOut ----

    def CreditOut(self, request, context):
        trans = _build_trans(
            tt_type=TT_BR_CREDIT,
            cmd=OP_CREDIT,
            login=request.login,
            price=-abs(request.amount),
            comment=request.comment,
        )
        try:
            with self._pool.get_connection() as cw:
                ret, ticket = cw.conn.trade_transaction(trans)
        except Exception as e:
            return pb.CreditOutResponse(ret_code=-1, ret_msg=str(e))
        return pb.CreditOutResponse(ret_code=ret, ret_msg="OK" if ret == RET_OK else mt4_error(ret), order=ticket)

    # ---- TradeTransaction (直接) ----

    def TradeTransaction(self, request, context):
        t = request.trans
        trans = _build_trans(
            tt_type=t.type,
            cmd=t.cmd,
            order=t.order,
            login=t.login,
            symbol=t.symbol,
            volume=t.volume,
            price=t.price,
            sl=t.sl,
            tp=t.tp,
            comment=t.comment,
            expiration=t.expiration,
            ie_deviation=t.ie_deviation,
        )
        try:
            with self._pool.get_connection() as cw:
                ret, ticket = cw.conn.trade_transaction(trans)
        except Exception as e:
            return pb.TradeTransactionResponse(ret_code=-1, ret_msg=str(e))
        return pb.TradeTransactionResponse(
            ret_code=ret, ret_msg="OK" if ret == RET_OK else mt4_error(ret), order=ticket
        )


def trans_symbol_from_order(record) -> str:
    """从 TradeRecord 提取品种名"""
    try:
        from mt4_types import decode_bytes
        return decode_bytes(record.symbol)
    except Exception:
        return ""
