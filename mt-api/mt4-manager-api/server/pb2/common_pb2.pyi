from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable
from typing import ClassVar as _ClassVar, Optional as _Optional

DESCRIPTOR: _descriptor.FileDescriptor

class MT4User(_message.Message):
    __slots__ = ("login", "group", "name", "email", "phone", "country", "city", "address", "comment", "status", "leverage", "agent_account", "balance", "credit", "regdate", "lastdate", "enable", "equity", "margin", "margin_free", "profit", "zipcode", "state", "id_card")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    GROUP_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    EMAIL_FIELD_NUMBER: _ClassVar[int]
    PHONE_FIELD_NUMBER: _ClassVar[int]
    COUNTRY_FIELD_NUMBER: _ClassVar[int]
    CITY_FIELD_NUMBER: _ClassVar[int]
    ADDRESS_FIELD_NUMBER: _ClassVar[int]
    COMMENT_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    LEVERAGE_FIELD_NUMBER: _ClassVar[int]
    AGENT_ACCOUNT_FIELD_NUMBER: _ClassVar[int]
    BALANCE_FIELD_NUMBER: _ClassVar[int]
    CREDIT_FIELD_NUMBER: _ClassVar[int]
    REGDATE_FIELD_NUMBER: _ClassVar[int]
    LASTDATE_FIELD_NUMBER: _ClassVar[int]
    ENABLE_FIELD_NUMBER: _ClassVar[int]
    EQUITY_FIELD_NUMBER: _ClassVar[int]
    MARGIN_FIELD_NUMBER: _ClassVar[int]
    MARGIN_FREE_FIELD_NUMBER: _ClassVar[int]
    PROFIT_FIELD_NUMBER: _ClassVar[int]
    ZIPCODE_FIELD_NUMBER: _ClassVar[int]
    STATE_FIELD_NUMBER: _ClassVar[int]
    ID_CARD_FIELD_NUMBER: _ClassVar[int]
    login: int
    group: str
    name: str
    email: str
    phone: str
    country: str
    city: str
    address: str
    comment: str
    status: str
    leverage: int
    agent_account: int
    balance: float
    credit: float
    regdate: int
    lastdate: int
    enable: int
    equity: float
    margin: float
    margin_free: float
    profit: float
    zipcode: str
    state: str
    id_card: str
    def __init__(self, login: _Optional[int] = ..., group: _Optional[str] = ..., name: _Optional[str] = ..., email: _Optional[str] = ..., phone: _Optional[str] = ..., country: _Optional[str] = ..., city: _Optional[str] = ..., address: _Optional[str] = ..., comment: _Optional[str] = ..., status: _Optional[str] = ..., leverage: _Optional[int] = ..., agent_account: _Optional[int] = ..., balance: _Optional[float] = ..., credit: _Optional[float] = ..., regdate: _Optional[int] = ..., lastdate: _Optional[int] = ..., enable: _Optional[int] = ..., equity: _Optional[float] = ..., margin: _Optional[float] = ..., margin_free: _Optional[float] = ..., profit: _Optional[float] = ..., zipcode: _Optional[str] = ..., state: _Optional[str] = ..., id_card: _Optional[str] = ...) -> None: ...

class MT4Trade(_message.Message):
    __slots__ = ("order", "login", "symbol", "digits", "cmd", "volume", "open_time", "open_price", "sl", "tp", "close_time", "close_price", "commission", "storage", "profit", "magic", "comment", "expiration", "state", "activation")
    ORDER_FIELD_NUMBER: _ClassVar[int]
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    SYMBOL_FIELD_NUMBER: _ClassVar[int]
    DIGITS_FIELD_NUMBER: _ClassVar[int]
    CMD_FIELD_NUMBER: _ClassVar[int]
    VOLUME_FIELD_NUMBER: _ClassVar[int]
    OPEN_TIME_FIELD_NUMBER: _ClassVar[int]
    OPEN_PRICE_FIELD_NUMBER: _ClassVar[int]
    SL_FIELD_NUMBER: _ClassVar[int]
    TP_FIELD_NUMBER: _ClassVar[int]
    CLOSE_TIME_FIELD_NUMBER: _ClassVar[int]
    CLOSE_PRICE_FIELD_NUMBER: _ClassVar[int]
    COMMISSION_FIELD_NUMBER: _ClassVar[int]
    STORAGE_FIELD_NUMBER: _ClassVar[int]
    PROFIT_FIELD_NUMBER: _ClassVar[int]
    MAGIC_FIELD_NUMBER: _ClassVar[int]
    COMMENT_FIELD_NUMBER: _ClassVar[int]
    EXPIRATION_FIELD_NUMBER: _ClassVar[int]
    STATE_FIELD_NUMBER: _ClassVar[int]
    ACTIVATION_FIELD_NUMBER: _ClassVar[int]
    order: int
    login: int
    symbol: str
    digits: int
    cmd: int
    volume: int
    open_time: int
    open_price: float
    sl: float
    tp: float
    close_time: int
    close_price: float
    commission: float
    storage: float
    profit: float
    magic: int
    comment: str
    expiration: int
    state: int
    activation: int
    def __init__(self, order: _Optional[int] = ..., login: _Optional[int] = ..., symbol: _Optional[str] = ..., digits: _Optional[int] = ..., cmd: _Optional[int] = ..., volume: _Optional[int] = ..., open_time: _Optional[int] = ..., open_price: _Optional[float] = ..., sl: _Optional[float] = ..., tp: _Optional[float] = ..., close_time: _Optional[int] = ..., close_price: _Optional[float] = ..., commission: _Optional[float] = ..., storage: _Optional[float] = ..., profit: _Optional[float] = ..., magic: _Optional[int] = ..., comment: _Optional[str] = ..., expiration: _Optional[int] = ..., state: _Optional[int] = ..., activation: _Optional[int] = ...) -> None: ...

class MT4Symbol(_message.Message):
    __slots__ = ("symbol", "description", "currency", "digits", "bid", "ask", "point", "spread", "contract_size", "margin_init", "margin_maint", "profit_mode", "swap_long", "swap_short", "swap_mode")
    SYMBOL_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    DIGITS_FIELD_NUMBER: _ClassVar[int]
    BID_FIELD_NUMBER: _ClassVar[int]
    ASK_FIELD_NUMBER: _ClassVar[int]
    POINT_FIELD_NUMBER: _ClassVar[int]
    SPREAD_FIELD_NUMBER: _ClassVar[int]
    CONTRACT_SIZE_FIELD_NUMBER: _ClassVar[int]
    MARGIN_INIT_FIELD_NUMBER: _ClassVar[int]
    MARGIN_MAINT_FIELD_NUMBER: _ClassVar[int]
    PROFIT_MODE_FIELD_NUMBER: _ClassVar[int]
    SWAP_LONG_FIELD_NUMBER: _ClassVar[int]
    SWAP_SHORT_FIELD_NUMBER: _ClassVar[int]
    SWAP_MODE_FIELD_NUMBER: _ClassVar[int]
    symbol: str
    description: str
    currency: str
    digits: int
    bid: float
    ask: float
    point: float
    spread: int
    contract_size: float
    margin_init: float
    margin_maint: float
    profit_mode: float
    swap_long: float
    swap_short: float
    swap_mode: int
    def __init__(self, symbol: _Optional[str] = ..., description: _Optional[str] = ..., currency: _Optional[str] = ..., digits: _Optional[int] = ..., bid: _Optional[float] = ..., ask: _Optional[float] = ..., point: _Optional[float] = ..., spread: _Optional[int] = ..., contract_size: _Optional[float] = ..., margin_init: _Optional[float] = ..., margin_maint: _Optional[float] = ..., profit_mode: _Optional[float] = ..., swap_long: _Optional[float] = ..., swap_short: _Optional[float] = ..., swap_mode: _Optional[int] = ...) -> None: ...

class MT4Group(_message.Message):
    __slots__ = ("group", "currency", "leverage", "margin_call", "margin_mode", "stop_out", "enable")
    GROUP_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    LEVERAGE_FIELD_NUMBER: _ClassVar[int]
    MARGIN_CALL_FIELD_NUMBER: _ClassVar[int]
    MARGIN_MODE_FIELD_NUMBER: _ClassVar[int]
    STOP_OUT_FIELD_NUMBER: _ClassVar[int]
    ENABLE_FIELD_NUMBER: _ClassVar[int]
    group: str
    currency: str
    leverage: int
    margin_call: float
    margin_mode: float
    stop_out: float
    enable: int
    def __init__(self, group: _Optional[str] = ..., currency: _Optional[str] = ..., leverage: _Optional[int] = ..., margin_call: _Optional[float] = ..., margin_mode: _Optional[float] = ..., stop_out: _Optional[float] = ..., enable: _Optional[int] = ...) -> None: ...

class MT4ManagerRights(_message.Message):
    __slots__ = ("login", "name", "ip_filter", "rights")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    IP_FILTER_FIELD_NUMBER: _ClassVar[int]
    RIGHTS_FIELD_NUMBER: _ClassVar[int]
    login: int
    name: str
    ip_filter: str
    rights: int
    def __init__(self, login: _Optional[int] = ..., name: _Optional[str] = ..., ip_filter: _Optional[str] = ..., rights: _Optional[int] = ...) -> None: ...

class MT4MarginLevel(_message.Message):
    __slots__ = ("login", "balance", "equity", "margin", "margin_free", "margin_level", "level_type", "profit")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    BALANCE_FIELD_NUMBER: _ClassVar[int]
    EQUITY_FIELD_NUMBER: _ClassVar[int]
    MARGIN_FIELD_NUMBER: _ClassVar[int]
    MARGIN_FREE_FIELD_NUMBER: _ClassVar[int]
    MARGIN_LEVEL_FIELD_NUMBER: _ClassVar[int]
    LEVEL_TYPE_FIELD_NUMBER: _ClassVar[int]
    PROFIT_FIELD_NUMBER: _ClassVar[int]
    login: int
    balance: float
    equity: float
    margin: float
    margin_free: float
    margin_level: float
    level_type: int
    profit: float
    def __init__(self, login: _Optional[int] = ..., balance: _Optional[float] = ..., equity: _Optional[float] = ..., margin: _Optional[float] = ..., margin_free: _Optional[float] = ..., margin_level: _Optional[float] = ..., level_type: _Optional[int] = ..., profit: _Optional[float] = ...) -> None: ...

class MT4OnlineRecord(_message.Message):
    __slots__ = ("login", "ip", "reason", "ping")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    IP_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    PING_FIELD_NUMBER: _ClassVar[int]
    login: int
    ip: str
    reason: str
    ping: int
    def __init__(self, login: _Optional[int] = ..., ip: _Optional[str] = ..., reason: _Optional[str] = ..., ping: _Optional[int] = ...) -> None: ...

class MT4RequestInfo(_message.Message):
    __slots__ = ("id", "login", "group", "balance", "status", "manager", "balance_val", "credit", "trade_symbol", "trade_cmd", "trade_price", "trade_volume", "trade_sl", "trade_tp", "trade_order", "time", "prices")
    ID_FIELD_NUMBER: _ClassVar[int]
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    GROUP_FIELD_NUMBER: _ClassVar[int]
    BALANCE_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    MANAGER_FIELD_NUMBER: _ClassVar[int]
    BALANCE_VAL_FIELD_NUMBER: _ClassVar[int]
    CREDIT_FIELD_NUMBER: _ClassVar[int]
    TRADE_SYMBOL_FIELD_NUMBER: _ClassVar[int]
    TRADE_CMD_FIELD_NUMBER: _ClassVar[int]
    TRADE_PRICE_FIELD_NUMBER: _ClassVar[int]
    TRADE_VOLUME_FIELD_NUMBER: _ClassVar[int]
    TRADE_SL_FIELD_NUMBER: _ClassVar[int]
    TRADE_TP_FIELD_NUMBER: _ClassVar[int]
    TRADE_ORDER_FIELD_NUMBER: _ClassVar[int]
    TIME_FIELD_NUMBER: _ClassVar[int]
    PRICES_FIELD_NUMBER: _ClassVar[int]
    id: int
    login: int
    group: str
    balance: str
    status: int
    manager: str
    balance_val: float
    credit: float
    trade_symbol: str
    trade_cmd: int
    trade_price: float
    trade_volume: int
    trade_sl: float
    trade_tp: float
    trade_order: int
    time: int
    prices: _containers.RepeatedScalarFieldContainer[float]
    def __init__(self, id: _Optional[int] = ..., login: _Optional[int] = ..., group: _Optional[str] = ..., balance: _Optional[str] = ..., status: _Optional[int] = ..., manager: _Optional[str] = ..., balance_val: _Optional[float] = ..., credit: _Optional[float] = ..., trade_symbol: _Optional[str] = ..., trade_cmd: _Optional[int] = ..., trade_price: _Optional[float] = ..., trade_volume: _Optional[int] = ..., trade_sl: _Optional[float] = ..., trade_tp: _Optional[float] = ..., trade_order: _Optional[int] = ..., time: _Optional[int] = ..., prices: _Optional[_Iterable[float]] = ...) -> None: ...

class MT4TradeTransaction(_message.Message):
    __slots__ = ("type", "cmd", "order", "login", "symbol", "volume", "price", "sl", "tp", "comment", "expiration", "ie_deviation")
    TYPE_FIELD_NUMBER: _ClassVar[int]
    CMD_FIELD_NUMBER: _ClassVar[int]
    ORDER_FIELD_NUMBER: _ClassVar[int]
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    SYMBOL_FIELD_NUMBER: _ClassVar[int]
    VOLUME_FIELD_NUMBER: _ClassVar[int]
    PRICE_FIELD_NUMBER: _ClassVar[int]
    SL_FIELD_NUMBER: _ClassVar[int]
    TP_FIELD_NUMBER: _ClassVar[int]
    COMMENT_FIELD_NUMBER: _ClassVar[int]
    EXPIRATION_FIELD_NUMBER: _ClassVar[int]
    IE_DEVIATION_FIELD_NUMBER: _ClassVar[int]
    type: int
    cmd: int
    order: int
    login: int
    symbol: str
    volume: int
    price: float
    sl: float
    tp: float
    comment: str
    expiration: int
    ie_deviation: float
    def __init__(self, type: _Optional[int] = ..., cmd: _Optional[int] = ..., order: _Optional[int] = ..., login: _Optional[int] = ..., symbol: _Optional[str] = ..., volume: _Optional[int] = ..., price: _Optional[float] = ..., sl: _Optional[float] = ..., tp: _Optional[float] = ..., comment: _Optional[str] = ..., expiration: _Optional[int] = ..., ie_deviation: _Optional[float] = ...) -> None: ...
