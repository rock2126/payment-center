"""MT4 Manager API C 结构体定义 (ctypes)

对应 MT4ManagerAPI.h 中的 C 结构体。
所有结构体均按照 MT4 DLL 的内存布局定义。

注意:
  - 结构体字段顺序和大小必须与 DLL 完全匹配
  - MT4 内部使用 32-bit int 表示 time_t
  - Windows 下字符串为 ANSI (cp1252), 非 UTF-8
  - volume 单位: 100 = 1.00 手

参考: MT4ManagerAPI.h (与 MetaTrader 4 Server 一起分发, \\api 目录)
"""
import ctypes
import struct
from datetime import datetime

# ==================== 错误码 ====================
RET_OK              = 0
RET_OK_NONE         = 1
RET_ERROR           = 2
RET_INVALID_DATA    = 3
RET_TECH_PROBLEM    = 4
RET_NO_CONNECTION   = 5
RET_BAD_ACCOUNT     = 6
RET_BAD_PASSWD      = 7
RET_OLD_VERSION     = 8
RET_NOT_ENOUGH_RIGHTS = 9
RET_TOO_FREQUENT    = 10
RET_MALFUNCTION     = 11
RET_TRADE_NOT_ALLOWED = 12
RET_CLIENT_NOT_FOUND = 13
RET_TRADE_DISABLE   = 14
RET_BAD_STOPS       = 15
RET_BAD_EXPIRATION  = 16
RET_TRADE_MODIFY    = 17
RET_BAD_VOLUME      = 19
RET_MARKET_CLOSED   = 20
RET_FALSE           = 0x100

# ==================== 交易操作类型 ====================
OP_BUY          = 0
OP_SELL         = 1
OP_BUY_LIMIT    = 2
OP_SELL_LIMIT   = 3
OP_BUY_STOP     = 4
OP_SELL_STOP    = 5
OP_BALANCE      = 6
OP_CREDIT       = 7
OP_CORRECTION   = 8
OP_BONUS        = 9
OP_COMMISSION   = 10

# ==================== TradeTransaction 类型 ====================
# 完整枚举值来自 MT4ManagerAPI.h TradeTransInfo.type
TT_PRICES_GET        = 0    # 内部价格请求 (不用于 TradeTransaction)
TT_PRICES_REQUOTE    = 1    # 内部重新报价 (不用于 TradeTransaction)

# 客户端操作 (64-74) — 由客户终端发起, Manager API 通常不直接使用
TT_ORDER_IE_OPEN     = 64   # 即时执行开仓
TT_ORDER_REQ_OPEN    = 65   # 请求执行开仓
TT_ORDER_MK_OPEN     = 66   # 市场执行开仓
TT_ORDER_PENDING_OPEN = 67  # 挂单
TT_ORDER_IE_CLOSE    = 68   # 即时执行平仓
TT_ORDER_REQ_CLOSE   = 69   # 请求执行平仓
TT_ORDER_MK_CLOSE    = 70   # 市场执行平仓
TT_ORDER_MODIFY      = 71   # 修改订单
TT_ORDER_DELETE      = 72   # 删除挂单
TT_ORDER_CLOSE_BY    = 73   # 对锁平仓
TT_ORDER_CLOSE_ALL   = 74   # 全部平仓

# Manager/Broker 操作 (75-83) — Manager API TradeTransaction 使用这些值
TT_BR_ORDER_OPEN     = 75   # Broker 开仓 (市价单/挂单均用此类型, cmd 区分)
TT_BR_ORDER_CLOSE    = 76   # Broker 平仓
TT_BR_ORDER_DELETE   = 77   # Broker 删除订单
TT_BR_ORDER_CLOSE_BY = 78   # Broker 对锁平仓
TT_BR_ORDER_CLOSE_ALL = 79  # Broker 全部平仓
TT_BR_ORDER_MODIFY   = 80   # Broker 修改价格/止损/止盈
TT_BR_ORDER_ACTIVATE = 81   # Broker 激活挂单
TT_BR_ORDER_COMMENT  = 82   # Broker 修改注释
TT_BR_BALANCE        = 83   # 余额/出入金/信用操作 (cmd=OP_BALANCE 或 OP_CREDIT)

# 兼容别名 (旧代码引用这些名称)
TT_NONE              = 0
TT_BR_CREDIT         = TT_BR_BALANCE   # 信用操作: cmd=OP_CREDIT
TT_BR_CORRECTION     = TT_BR_BALANCE   # 校正操作: cmd=OP_BALANCE

# ==================== Pumping 事件码 ====================
PUMP_START_PUMPING   = 0
PUMP_UPDATE_SYMBOLS  = 1
PUMP_UPDATE_GROUPS   = 2
PUMP_UPDATE_USERS    = 3
PUMP_UPDATE_ONLINE   = 4
PUMP_UPDATE_BIDASK   = 5
PUMP_UPDATE_NEWS     = 6
PUMP_UPDATE_NEWS_BODY = 8
PUMP_UPDATE_MAIL     = 9
PUMP_UPDATE_TRADES   = 10
PUMP_UPDATE_REQUESTS = 11
PUMP_UPDATE_PLUGINS  = 12
PUMP_UPDATE_ACTIVATION = 13
PUMP_UPDATE_MARGINCALL = 14
PUMP_STOP_PUMPING    = 15
PUMP_UPDATE_NEWS_NEW = 16

# Extended pumping transaction types
TRANS_ADD       = 0
TRANS_DELETE    = 1
TRANS_UPDATE    = 2
TRANS_CHANGE_GRP = 3

# ==================== MarginLevel 状态 ====================
MARGINLEVEL_OK       = 0
MARGINLEVEL_MARGINCALL = 1
MARGINLEVEL_STOPOUT  = 2

# ==================== Dealer 事件码 ====================
DEAL_START_DEALING   = 0   # 来自 MT4ManagerAPI.h enum
DEAL_REQUEST_NEW     = 1
DEAL_STOP_DEALING    = 2

# ==================== Activation 标志 ====================
ACTIVATION_SL            = 0x01
ACTIVATION_TP            = 0x02
ACTIVATION_PENDING       = 0x04
ACTIVATION_SL_ROLLBACK   = 0x10
ACTIVATION_TP_ROLLBACK   = 0x20
ACTIVATION_PENDING_ROLLBACK = 0x40
ACTIVATION_STOPOUT       = 0x100
ACTIVATION_STOPOUT_ROLLBACK = 0x200

# ==================== Manager Rights 位标志 ====================
MANAGER_RIGHT_CONFIRMED  = 0x0001
MANAGER_RIGHT_TECHNICAL  = 0x0002
MANAGER_RIGHT_BROKER     = 0x0004
MANAGER_RIGHT_ADMIN      = 0x0008
MANAGER_RIGHT_RISK       = 0x0010

# ==================== C 结构体定义 ====================

class TradeTransInfo(ctypes.Structure):
    """交易指令结构体 - 用于 TradeTransaction 调用
    
    对应 MT4ManagerAPI.h 中的 TradeTransInfo
    """
    _pack_ = 1
    _fields_ = [
        ("type",         ctypes.c_ubyte),    # 1: 交易类型 TT_BR_ORDER_OPEN 等
        ("flags",        ctypes.c_byte),     # 1
        ("cmd",          ctypes.c_short),    # 2: OP_BUY, OP_SELL 等 (short, 非 int)
        ("order",        ctypes.c_int),      # 4: 订单 ticket (平仓/修改时填写)
        ("orderby",      ctypes.c_int),      # 4: 账户号 (开仓方 login)
        ("symbol",       ctypes.c_char * 12),# 12
        ("volume",       ctypes.c_int),      # 4: 手数×100
        ("price",        ctypes.c_double),   # 8
        ("sl",           ctypes.c_double),   # 8
        ("tp",           ctypes.c_double),   # 8
        ("ie_deviation", ctypes.c_int),      # 4: 点差偏差 (int, 非 double)
        ("comment",      ctypes.c_char * 32),# 32
        ("expiration",   ctypes.c_int),      # 4: 挂单过期时间 (__time32_t)
        ("crc",          ctypes.c_int),      # 4
    ]
    # Total: 1+1+2+4+4+12+4+8+8+8+4+32+4+4 = 96 bytes (匹配 MT4ManagerAPI.h)

    def __repr__(self):
        return (
            f"TradeTransInfo(type={self.type}, cmd={self.cmd}, orderby={self.orderby}, "
            f"symbol={self.symbol!r}, volume={self.volume}, price={self.price})"
        )


class TradeRecord(ctypes.Structure):
    """订单记录 - 开仓/历史订单
    
    对应 MT4ManagerAPI.h 中的 TradeRecord
    """
    _pack_ = 1
    _fields_ = [
        ("order",              ctypes.c_int),      # 4  ticket
        ("login",              ctypes.c_int),      # 4
        ("symbol",             ctypes.c_char * 12),# 12
        ("digits",             ctypes.c_int),      # 4
        ("cmd",                ctypes.c_int),      # 4  OP_BUY etc
        ("volume",             ctypes.c_int),      # 4
        ("open_time",          ctypes.c_int),      # 4  unix time
        ("state",              ctypes.c_int),      # 4
        ("open_price",         ctypes.c_double),   # 8
        ("sl",                 ctypes.c_double),   # 8
        ("tp",                 ctypes.c_double),   # 8
        ("close_time",         ctypes.c_int),      # 4
        ("gw_volume",          ctypes.c_double),   # 8
        ("expiration",         ctypes.c_int),      # 4
        ("reason",             ctypes.c_char * 2), # 2
        ("_padding1",          ctypes.c_char * 2), # 2  对齐
        ("reserved2",          ctypes.c_int * 2),  # 8
        ("commission",         ctypes.c_double),   # 8
        ("commission_agent",   ctypes.c_double),   # 8
        ("storage",            ctypes.c_double),   # 8  隔夜利息
        ("close_price",        ctypes.c_double),   # 8
        ("profit",             ctypes.c_double),   # 8
        ("taxes",              ctypes.c_double),   # 8
        ("magic",              ctypes.c_int),      # 4
        ("comment",            ctypes.c_char * 32),# 32
        ("internal_id",        ctypes.c_int),      # 4
        ("activation",         ctypes.c_int),      # 4  激活标志
        ("gw_order",           ctypes.c_int),      # 4
        ("reserved3",          ctypes.c_int * 2),  # 8
    ]

    def is_open(self) -> bool:
        """是否是开仓订单 (非历史)"""
        return self.close_time == 0 and self.cmd <= OP_SELL_STOP

    def is_pending(self) -> bool:
        return OP_BUY_LIMIT <= self.cmd <= OP_SELL_STOP

    def is_balance(self) -> bool:
        return self.cmd in (OP_BALANCE, OP_CREDIT, OP_CORRECTION)

    def __repr__(self):
        return (
            f"TradeRecord(#{self.order} login={self.login} symbol={self.symbol!r} "
            f"cmd={self.cmd} volume={self.volume} open_price={self.open_price})"
        )


class UserRecord(ctypes.Structure):
    """用户账户记录
    
    对应 MT4ManagerAPI.h 中的 UserRecord
    """
    _pack_ = 1
    _fields_ = [
        ("login",                   ctypes.c_int),        # 4
        ("group",                   ctypes.c_char * 16),  # 16
        ("password",                ctypes.c_char * 16),  # 16
        ("enable",                  ctypes.c_int),        # 4
        ("enable_change_password",  ctypes.c_int),        # 4
        ("enable_read_only",        ctypes.c_int),        # 4
        ("reserved",                ctypes.c_int * 3),    # 12
        ("name",                    ctypes.c_char * 128), # 128
        ("country",                 ctypes.c_char * 48),  # 48
        ("city",                    ctypes.c_char * 48),  # 48
        ("state",                   ctypes.c_char * 32),  # 32
        ("zipcode",                 ctypes.c_char * 16),  # 16
        ("address",                 ctypes.c_char * 128), # 128
        ("phone",                   ctypes.c_char * 32),  # 32
        ("email",                   ctypes.c_char * 64),  # 64
        ("comment",                 ctypes.c_char * 64),  # 64
        ("id",                      ctypes.c_char * 68),  # 68 身份证/护照
        ("status",                  ctypes.c_char * 16),  # 16
        ("regdate",                 ctypes.c_int),        # 4
        ("lastdate",                ctypes.c_int),        # 4
        ("leverage",                ctypes.c_int),        # 4
        ("agent_account",           ctypes.c_int),        # 4
        ("balance_deposit",         ctypes.c_int),        # 4
        ("balance_type",            ctypes.c_int),        # 4
        ("balance",                 ctypes.c_double),     # 8
        ("prevmonthbalance",        ctypes.c_double),     # 8
        ("prevbalance",             ctypes.c_double),     # 8
        ("credit",                  ctypes.c_double),     # 8
        ("interestrate",            ctypes.c_double),     # 8
        ("taxes",                   ctypes.c_double),     # 8
        ("send_reports",            ctypes.c_double),     # 8
        ("mqid",                    ctypes.c_int),        # 4
        ("user_color",              ctypes.c_int),        # 4
        ("unused",                  ctypes.c_int * 2),    # 8
        ("password2",               ctypes.c_char * 16),  # 16 投资者密码
        ("prevmonthequity",         ctypes.c_double),     # 8
        ("prevequity",              ctypes.c_double),     # 8
        ("publickey",               ctypes.c_ubyte * 8),  # 8
        ("reserved2",               ctypes.c_int),        # 4
        ("unused2",                 ctypes.c_int),        # 4
        ("phone2",                  ctypes.c_char * 16),  # 16
        ("reserved3",               ctypes.c_int * 2),    # 8
    ]

    def get_str(self, field: bytes) -> str:
        """安全解码字段 (ANSI -> str)"""
        try:
            return field.rstrip(b'\x00').decode('cp1252', errors='replace')
        except Exception:
            return ''

    def __repr__(self):
        return (
            f"UserRecord(login={self.login}, group={self.group!r}, "
            f"name={self.name!r}, balance={self.balance})"
        )


class ConSymbol(ctypes.Structure):
    """品种配置结构体 (精简版)
    
    对应 MT4ManagerAPI.h 中的 ConSymbol (完整版超过 1KB, 此处仅保留常用字段)
    完整结构体大小为 2312 字节
    """
    _pack_ = 1
    _fields_ = [
        ("symbol",          ctypes.c_char * 12),  # 品种名
        ("description",     ctypes.c_char * 64),  # 描述
        ("source",          ctypes.c_char * 12),  # 数据源
        ("currency",        ctypes.c_char * 12),  # 计价货币
        ("type",            ctypes.c_int),         # 类型
        ("digits",          ctypes.c_int),         # 小数位
        ("trade",           ctypes.c_int),
        ("background_color", ctypes.c_uint),
        ("count",           ctypes.c_int),
        ("count_original",  ctypes.c_int),
        ("external_unused", ctypes.c_int * 4),
        ("realtime",        ctypes.c_int),
        ("starting",        ctypes.c_int),
        ("expiration",      ctypes.c_int),
        ("sessions",        ctypes.c_char * 432),  # ConSession 数组占位
        ("profit_mode",     ctypes.c_int),
        ("filter",          ctypes.c_int),
        ("filter_counter",  ctypes.c_int),
        ("filter_limit",    ctypes.c_double),
        ("filter_smoothing", ctypes.c_int),
        ("filter_pipe",     ctypes.c_int),
        ("spread",          ctypes.c_int),
        ("spread_balance",  ctypes.c_int),
        ("exemode",         ctypes.c_int),
        ("swap_enable",     ctypes.c_int),
        ("swap_type",       ctypes.c_int),
        ("swap_long",       ctypes.c_double),
        ("swap_short",      ctypes.c_double),
        ("swap_rollover3days", ctypes.c_int),
        ("contract_size",   ctypes.c_double),
        ("tick_value",      ctypes.c_double),
        ("tick_size",       ctypes.c_double),
        ("stops_level",     ctypes.c_int),
        ("gtc_pendings",    ctypes.c_int),
        ("margin_mode",     ctypes.c_int),
        ("margin_initial",  ctypes.c_double),
        ("margin_maintenance", ctypes.c_double),
        ("margin_hedged",   ctypes.c_double),
        ("margin_divider",  ctypes.c_double),
        ("margin_currency", ctypes.c_char * 12),
        ("freeze_level",    ctypes.c_int),
        ("value_date",      ctypes.c_int),
        ("quotes_delay",    ctypes.c_int),
        ("swap3",           ctypes.c_int),
        ("reserved",        ctypes.c_int * 39),
    ]
    # Note: 完整 ConSymbol 结构更大, 按需扩展


class ConGroup(ctypes.Structure):
    """组配置 (精简版)"""
    _pack_ = 1
    _fields_ = [
        ("group",           ctypes.c_char * 16),
        ("server",          ctypes.c_char * 16),
        ("enable",          ctypes.c_int),
        ("timeout",         ctypes.c_int),
        ("adv_auth",        ctypes.c_int),
        ("otp_mode",        ctypes.c_int),
        ("company",         ctypes.c_char * 128),
        ("signature",       ctypes.c_char * 128),
        ("support_page",    ctypes.c_char * 128),
        ("smtp_server",     ctypes.c_char * 64),
        ("smtp_login",      ctypes.c_char * 32),
        ("smtp_password",   ctypes.c_char * 32),
        ("support_email",   ctypes.c_char * 50),
        ("templates",       ctypes.c_char * 32),
        ("copies",          ctypes.c_int),
        ("reports",         ctypes.c_int),
        ("default_leverage", ctypes.c_int),
        ("default_deposit", ctypes.c_int),
        ("maxsecurities",   ctypes.c_int),
        ("securities",      ctypes.c_char * (128 * 12 + 128 * 16)),  # ConGroupSec 数组占位 (实际更大)
        ("currency",        ctypes.c_char * 16),
        ("credit",          ctypes.c_int),
        ("margin_call",     ctypes.c_double),
        ("margin_mode",     ctypes.c_int),
        ("margin_stopout",  ctypes.c_double),
        ("interest_rate",   ctypes.c_double),
        ("use_swap",        ctypes.c_int),
        ("news",            ctypes.c_int),
        ("rights",          ctypes.c_int),
        ("check_ie_prices", ctypes.c_int),
        ("maxpositions",    ctypes.c_int),
        ("close_reopen",    ctypes.c_int),
        ("hedge_prohibited", ctypes.c_int),
        ("close_fifo",      ctypes.c_int),
        ("hedge_largepeg",  ctypes.c_double),
        ("reserved",        ctypes.c_int * 62),
    ]


class MarginLevel(ctypes.Structure):
    """保证金级别"""
    _pack_ = 1
    _fields_ = [
        ("login",           ctypes.c_int),
        ("group",           ctypes.c_char * 16),
        ("currency",        ctypes.c_char * 16),
        ("balance",         ctypes.c_double),
        ("credit",          ctypes.c_double),
        ("margin",          ctypes.c_double),
        ("margin_free",     ctypes.c_double),
        ("margin_level",    ctypes.c_double),
        ("equity",          ctypes.c_double),
        ("profit",          ctypes.c_double),
        ("storage",         ctypes.c_double),
        ("commission",      ctypes.c_double),
        ("floating",        ctypes.c_double),
        ("margin_type",     ctypes.c_int),
        ("level_type",      ctypes.c_int),    # 0=OK, 1=MarginCall, 2=StopOut
        ("reserved",        ctypes.c_int * 2),
    ]


class RequestInfo(ctypes.Structure):
    """Dealer 请求"""
    _pack_ = 1
    _fields_ = [
        ("id",              ctypes.c_int),
        ("manager",         ctypes.c_int),
        ("login",           ctypes.c_int),
        ("group",           ctypes.c_char * 16),
        ("balance",         ctypes.c_double),
        ("credit",          ctypes.c_double),
        ("status",          ctypes.c_int),
        ("time",            ctypes.c_int),
        ("trade",           TradeTransInfo),
        ("prices",          ctypes.c_double * 32),
        ("reserved",        ctypes.c_int * 4),
    ]


class OnlineRecord(ctypes.Structure):
    """在线客户记录"""
    _pack_ = 1
    _fields_ = [
        ("login",           ctypes.c_int),
        ("ip",              ctypes.c_char * 16),
        ("start",           ctypes.c_int),
        ("pingms",          ctypes.c_int),
        ("agent",           ctypes.c_char * 16),
        ("reasons",         ctypes.c_char * 16),
        ("reserved",        ctypes.c_int * 8),
    ]


class RateInfo(ctypes.Structure):
    """历史 K 线 Bar (OHLCV)

    对应 MT4ManagerAPI.h 中的 RateInfo。
    ctm 是 bar 开盘时间 (unix 32-bit)。
    open/high/low/close 均为整数，单位 = 点 (point)，除以 10^digits 得实际价格。
    vol 是成交量 (tick 计数)。
    """
    _pack_ = 1
    _fields_ = [
        ("ctm",   ctypes.c_uint),    # 4  bar 开盘时间 (UTC unix)
        ("open",  ctypes.c_int),     # 4  开盘价 (整数点, 实际价格 = open / 10^digits)
        ("high",  ctypes.c_int),     # 4  最高价偏移 (相对 open 的点差)
        ("low",   ctypes.c_int),     # 4  最低价偏移 (相对 open 的点差)
        ("close", ctypes.c_int),     # 4  收盘价偏移 (相对 open 的点差)
        ("vol",   ctypes.c_double),  # 8  成交量 (tick count)
    ]  # total 28 bytes (匹配 MT4ManagerAPI.h #pragma pack(push,1))

    def __repr__(self):
        return (
            f"RateInfo(ctm={self.ctm}, O={self.open}, H={self.high}, "
            f"L={self.low}, C={self.close}, V={self.vol})"
        )


class ChartInfo(ctypes.Structure):
    """K 线请求参数

    对应 MT4ManagerAPI.h 中的 ChartInfo。
    period: 分钟数 (1,5,15,30,60,240,1440 等) 或 PERIOD_* 常量。
    """
    _pack_ = 1
    _fields_ = [
        ("symbol",  ctypes.c_char * 12),  # 品种名
        ("period",  ctypes.c_int),         # 时间周期（分钟）
        ("start",   ctypes.c_uint),        # 开始时间 (unix, 0=最旧)
        ("bars",    ctypes.c_int),         # 最多返回 bar 数
    ]  # total 24 bytes


# MT4 内置时间周期常量 (分钟)
PERIOD_M1   = 1
PERIOD_M5   = 5
PERIOD_M15  = 15
PERIOD_M30  = 30
PERIOD_H1   = 60
PERIOD_H4   = 240
PERIOD_D1   = 1440
PERIOD_W1   = 10080
PERIOD_MN   = 43200

PERIOD_NAMES = {
    1: "M1", 5: "M5", 15: "M15", 30: "M30",
    60: "H1", 240: "H4", 1440: "D1",
    10080: "W1", 43200: "MN",
}


class ConManager(ctypes.Structure):
    """Manager 权限配置"""
    _pack_ = 1
    _fields_ = [
        ("login",           ctypes.c_int),
        ("name",            ctypes.c_char * 32),
        ("rights",          ctypes.c_int),
        ("unused",          ctypes.c_int),
        ("groups",          ctypes.c_char * 8192),   # 允许的组列表
        ("information",     ctypes.c_char * 8192),   # 可访问的信息
        ("ip_filter",       ctypes.c_char * 512),
        ("timeout",         ctypes.c_int),
        ("max_securities",  ctypes.c_int),
        ("reserved",        ctypes.c_int * 62),
    ]


# ==================== 辅助函数 ====================

def decode_bytes(b: bytes) -> str:
    """安全解码 MT4 字节字段 (ANSI/cp1252 -> str)"""
    if not b:
        return ''
    try:
        return b.rstrip(b'\x00').decode('cp1252', errors='replace')
    except Exception:
        return b.rstrip(b'\x00').decode('latin-1', errors='replace')


def encode_str(s: str, max_len: int) -> bytes:
    """str -> bytes，截断到 max_len 并确保非NULL"""
    if not s:
        return b''
    try:
        encoded = s.encode('cp1252', errors='replace')
    except Exception:
        encoded = s.encode('latin-1', errors='replace')
    return encoded[:max_len - 1]  # 留一位给 NULL terminator
