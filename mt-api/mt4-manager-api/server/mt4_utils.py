"""MT4 Manager API 工具函数

- 错误码/描述
- proto ↔ ctypes 数据转换
- 日志辅助
"""
import logging
import time
from typing import Optional

from mt4_types import (
    UserRecord, TradeRecord, ConSymbol, ConGroup, MarginLevel, RequestInfo, OnlineRecord,
    RET_OK, RET_ERROR, RET_OK_NONE, RET_CLIENT_NOT_FOUND,
    OP_BUY, OP_SELL, OP_BUY_LIMIT, OP_SELL_LIMIT, OP_BUY_STOP, OP_SELL_STOP,
    OP_BALANCE, OP_CREDIT,
    TT_ORDER_OPEN, TT_ORDER_PENDING, TT_ORDER_CLOSE, TT_ORDER_DELETE,
    TT_ORDER_MODIFY, TT_BR_BALANCE, TT_BR_CREDIT, TT_BR_CORRECTION,
    MARGINLEVEL_OK, MARGINLEVEL_MARGINCALL, MARGINLEVEL_STOPOUT,
    decode_bytes, encode_str,
)

logger = logging.getLogger(__name__)

# ==================== 错误码 ====================

SUCCESS     = RET_OK
NOT_FOUND   = RET_CLIENT_NOT_FOUND

# 常用错误码描述
_ERROR_MSGS = {
    0:  "OK",
    1:  "OK, no data",
    2:  "Generic error",
    3:  "Invalid data",
    4:  "Technical problem",
    5:  "No connection",
    6:  "Bad account",
    7:  "Bad password",
    8:  "Old version",
    9:  "Insufficient rights",
    10: "Too frequent",
    11: "Malfunction",
    12: "Trade not allowed",
    13: "Client not found",
    14: "Trade disabled",
    15: "Bad stops",
    16: "Bad expiration",
    17: "Trade modify denied",
    19: "Bad volume",
    20: "Market closed",
}


def mt4_error(ret_code: int, conn=None) -> str:
    """获取错误描述"""
    if conn is not None:
        try:
            desc = conn.error_description(ret_code)
            if desc:
                return desc
        except Exception:
            pass
    return _ERROR_MSGS.get(ret_code, f"Unknown error {ret_code}")


def get_current_timestamp() -> int:
    return int(time.time())


# ==================== CMD 类型映射 ====================

CMD_NAMES = {
    OP_BUY:       "BUY",
    OP_SELL:      "SELL",
    OP_BUY_LIMIT: "BUY_LIMIT",
    OP_SELL_LIMIT:"SELL_LIMIT",
    OP_BUY_STOP:  "BUY_STOP",
    OP_SELL_STOP: "SELL_STOP",
    OP_BALANCE:   "BALANCE",
    OP_CREDIT:    "CREDIT",
    6:            "BALANCE",
    7:            "CREDIT",
    8:            "CORRECTION",
}

CMD_FROM_STR = {v: k for k, v in CMD_NAMES.items()}


def cmd_to_str(cmd: int) -> str:
    return CMD_NAMES.get(cmd, f"CMD_{cmd}")


def str_to_cmd(s: str) -> int:
    return CMD_FROM_STR.get(s.upper(), OP_BUY)


# ==================== UserRecord → proto dict ====================

def build_user_dict(r: UserRecord) -> dict:
    """UserRecord → dict (对应 MT4User proto)"""
    return {
        "login":         r.login,
        "group":         decode_bytes(r.group),
        "name":          decode_bytes(r.name),
        "email":         decode_bytes(r.email),
        "phone":         decode_bytes(r.phone),
        "country":       decode_bytes(r.country),
        "city":          decode_bytes(r.city),
        "address":       decode_bytes(r.address),
        "comment":       decode_bytes(r.comment),
        "status":        decode_bytes(r.status),
        "leverage":      r.leverage,
        "agent_account": r.agent_account,
        "balance":       r.balance,
        "credit":        r.credit,
        "regdate":       r.regdate,
        "lastdate":      r.lastdate,
        "enable":        r.enable,
        "zipcode":       decode_bytes(r.zipcode),
        "state":         decode_bytes(r.state),
        "id_card":       decode_bytes(r.id),
    }


def build_trade_dict(r: TradeRecord) -> dict:
    """TradeRecord → dict (对应 MT4Trade proto)"""
    return {
        "order":       r.order,
        "login":       r.login,
        "symbol":      decode_bytes(r.symbol),
        "digits":      r.digits,
        "cmd":         r.cmd,
        "volume":      r.volume,
        "open_time":   r.open_time,
        "open_price":  r.open_price,
        "sl":          r.sl,
        "tp":          r.tp,
        "close_time":  r.close_time,
        "close_price": r.close_price,
        "commission":  r.commission,
        "storage":     r.storage,
        "profit":      r.profit,
        "magic":       r.magic,
        "comment":     decode_bytes(r.comment),
        "expiration":  r.expiration,
        "state":       r.state,
        "activation":  r.activation,
    }


def build_symbol_dict(r: ConSymbol) -> dict:
    return {
        "symbol":       decode_bytes(r.symbol),
        "description":  decode_bytes(r.description),
        "currency":     decode_bytes(r.currency),
        "digits":       r.digits,
        "spread":       r.spread,
        "contract_size":r.contract_size,
        "swap_long":    r.swap_long,
        "swap_short":   r.swap_short,
        "swap_mode":    r.swap_type,
        "margin_init":  r.margin_initial,
        "margin_maint": r.margin_maintenance,
    }


def build_group_dict(r: ConGroup) -> dict:
    return {
        "group":       decode_bytes(r.group),
        "currency":    decode_bytes(r.currency),
        "leverage":    r.default_leverage,
        "margin_call": r.margin_call,
        "stop_out":    r.margin_stopout,
        "enable":      r.enable,
    }


def build_margin_dict(r: MarginLevel) -> dict:
    return {
        "login":        r.login,
        "balance":      r.balance,
        "equity":       r.equity,
        "margin":       r.margin,
        "margin_free":  r.margin_free,
        "margin_level": r.margin_level,
        "level_type":   r.level_type,
        "profit":       r.profit,
    }


def build_online_dict(r: OnlineRecord) -> dict:
    return {
        "login":  r.login,
        "ip":     decode_bytes(r.ip),
        "reason": decode_bytes(r.reasons),
        "ping":   r.pingms,
    }


def build_request_dict(r: RequestInfo) -> dict:
    return {
        "id":           r.id,
        "login":        r.login,
        "group":        decode_bytes(r.group),
        "balance_val":  r.balance,
        "credit":       r.credit,
        "status":       r.status,
        "time":         r.time,
        "trade_symbol": decode_bytes(r.trade.symbol),
        "trade_cmd":    r.trade.cmd,
        "trade_price":  r.trade.price,
        "trade_volume": r.trade.volume,
        "trade_sl":     r.trade.sl,
        "trade_tp":     r.trade.tp,
        "trade_order":  r.trade.order,
        "prices":       list(r.prices[:10]),
    }
