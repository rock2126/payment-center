import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class GetUserRequest(_message.Message):
    __slots__ = ("login",)
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    login: int
    def __init__(self, login: _Optional[int] = ...) -> None: ...

class GetUserResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "user")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    USER_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    user: _common_pb2.MT4User
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., user: _Optional[_Union[_common_pb2.MT4User, _Mapping]] = ...) -> None: ...

class GetUsersRequest(_message.Message):
    __slots__ = ("group", "login")
    GROUP_FIELD_NUMBER: _ClassVar[int]
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    group: str
    login: int
    def __init__(self, group: _Optional[str] = ..., login: _Optional[int] = ...) -> None: ...

class GetUsersResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "users")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    USERS_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    users: _containers.RepeatedCompositeFieldContainer[_common_pb2.MT4User]
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., users: _Optional[_Iterable[_Union[_common_pb2.MT4User, _Mapping]]] = ...) -> None: ...

class GetUsersOnlineRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class GetUsersOnlineResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "records")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    RECORDS_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    records: _containers.RepeatedCompositeFieldContainer[_common_pb2.MT4OnlineRecord]
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., records: _Optional[_Iterable[_Union[_common_pb2.MT4OnlineRecord, _Mapping]]] = ...) -> None: ...

class GetOpenOrdersRequest(_message.Message):
    __slots__ = ("group",)
    GROUP_FIELD_NUMBER: _ClassVar[int]
    group: str
    def __init__(self, group: _Optional[str] = ...) -> None: ...

class GetOpenOrdersResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "orders")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ORDERS_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    orders: _containers.RepeatedCompositeFieldContainer[_common_pb2.MT4Trade]
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., orders: _Optional[_Iterable[_Union[_common_pb2.MT4Trade, _Mapping]]] = ...) -> None: ...

class GetOrdersByLoginRequest(_message.Message):
    __slots__ = ("login", "group")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    GROUP_FIELD_NUMBER: _ClassVar[int]
    login: int
    group: str
    def __init__(self, login: _Optional[int] = ..., group: _Optional[str] = ...) -> None: ...

class GetOrdersByLoginResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "orders")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ORDERS_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    orders: _containers.RepeatedCompositeFieldContainer[_common_pb2.MT4Trade]
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., orders: _Optional[_Iterable[_Union[_common_pb2.MT4Trade, _Mapping]]] = ...) -> None: ...

class GetHistoryRequest(_message.Message):
    __slots__ = ("login", "from_time", "to_time")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    FROM_TIME_FIELD_NUMBER: _ClassVar[int]
    TO_TIME_FIELD_NUMBER: _ClassVar[int]
    login: int
    from_time: int
    to_time: int
    def __init__(self, login: _Optional[int] = ..., from_time: _Optional[int] = ..., to_time: _Optional[int] = ...) -> None: ...

class GetHistoryResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "trades")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    TRADES_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    trades: _containers.RepeatedCompositeFieldContainer[_common_pb2.MT4Trade]
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., trades: _Optional[_Iterable[_Union[_common_pb2.MT4Trade, _Mapping]]] = ...) -> None: ...

class GetSymbolRequest(_message.Message):
    __slots__ = ("symbol",)
    SYMBOL_FIELD_NUMBER: _ClassVar[int]
    symbol: str
    def __init__(self, symbol: _Optional[str] = ...) -> None: ...

class GetSymbolResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "symbol")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    SYMBOL_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    symbol: _common_pb2.MT4Symbol
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., symbol: _Optional[_Union[_common_pb2.MT4Symbol, _Mapping]] = ...) -> None: ...

class GetAllSymbolsRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class GetAllSymbolsResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "symbols")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    SYMBOLS_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    symbols: _containers.RepeatedCompositeFieldContainer[_common_pb2.MT4Symbol]
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., symbols: _Optional[_Iterable[_Union[_common_pb2.MT4Symbol, _Mapping]]] = ...) -> None: ...

class GetGroupsRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class GetGroupsResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "groups")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    GROUPS_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    groups: _containers.RepeatedCompositeFieldContainer[_common_pb2.MT4Group]
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., groups: _Optional[_Iterable[_Union[_common_pb2.MT4Group, _Mapping]]] = ...) -> None: ...

class GetMarginLevelRequest(_message.Message):
    __slots__ = ("login",)
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    login: int
    def __init__(self, login: _Optional[int] = ...) -> None: ...

class GetMarginLevelResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "level")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    LEVEL_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    level: _common_pb2.MT4MarginLevel
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., level: _Optional[_Union[_common_pb2.MT4MarginLevel, _Mapping]] = ...) -> None: ...

class GetAllMarginLevelsRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class GetAllMarginLevelsResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "levels")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    LEVELS_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    levels: _containers.RepeatedCompositeFieldContainer[_common_pb2.MT4MarginLevel]
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., levels: _Optional[_Iterable[_Union[_common_pb2.MT4MarginLevel, _Mapping]]] = ...) -> None: ...

class StreamEventsRequest(_message.Message):
    __slots__ = ("event_types",)
    EVENT_TYPES_FIELD_NUMBER: _ClassVar[int]
    event_types: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, event_types: _Optional[_Iterable[str]] = ...) -> None: ...

class StreamEvent(_message.Message):
    __slots__ = ("event_type", "trans_type", "timestamp", "trade", "user", "quote", "margin")
    EVENT_TYPE_FIELD_NUMBER: _ClassVar[int]
    TRANS_TYPE_FIELD_NUMBER: _ClassVar[int]
    TIMESTAMP_FIELD_NUMBER: _ClassVar[int]
    TRADE_FIELD_NUMBER: _ClassVar[int]
    USER_FIELD_NUMBER: _ClassVar[int]
    QUOTE_FIELD_NUMBER: _ClassVar[int]
    MARGIN_FIELD_NUMBER: _ClassVar[int]
    event_type: str
    trans_type: int
    timestamp: int
    trade: _common_pb2.MT4Trade
    user: _common_pb2.MT4User
    quote: _common_pb2.MT4Symbol
    margin: _common_pb2.MT4MarginLevel
    def __init__(self, event_type: _Optional[str] = ..., trans_type: _Optional[int] = ..., timestamp: _Optional[int] = ..., trade: _Optional[_Union[_common_pb2.MT4Trade, _Mapping]] = ..., user: _Optional[_Union[_common_pb2.MT4User, _Mapping]] = ..., quote: _Optional[_Union[_common_pb2.MT4Symbol, _Mapping]] = ..., margin: _Optional[_Union[_common_pb2.MT4MarginLevel, _Mapping]] = ...) -> None: ...

class GetKlinesRequest(_message.Message):
    __slots__ = ("symbol", "period", "from_time", "count")
    SYMBOL_FIELD_NUMBER: _ClassVar[int]
    PERIOD_FIELD_NUMBER: _ClassVar[int]
    FROM_TIME_FIELD_NUMBER: _ClassVar[int]
    COUNT_FIELD_NUMBER: _ClassVar[int]
    symbol: str
    period: int
    from_time: int
    count: int
    def __init__(self, symbol: _Optional[str] = ..., period: _Optional[int] = ..., from_time: _Optional[int] = ..., count: _Optional[int] = ...) -> None: ...

class MT4Kline(_message.Message):
    __slots__ = ("time", "open", "high", "low", "close", "volume")
    TIME_FIELD_NUMBER: _ClassVar[int]
    OPEN_FIELD_NUMBER: _ClassVar[int]
    HIGH_FIELD_NUMBER: _ClassVar[int]
    LOW_FIELD_NUMBER: _ClassVar[int]
    CLOSE_FIELD_NUMBER: _ClassVar[int]
    VOLUME_FIELD_NUMBER: _ClassVar[int]
    time: int
    open: float
    high: float
    low: float
    close: float
    volume: float
    def __init__(self, time: _Optional[int] = ..., open: _Optional[float] = ..., high: _Optional[float] = ..., low: _Optional[float] = ..., close: _Optional[float] = ..., volume: _Optional[float] = ...) -> None: ...

class GetKlinesResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "symbol", "period", "bars")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    SYMBOL_FIELD_NUMBER: _ClassVar[int]
    PERIOD_FIELD_NUMBER: _ClassVar[int]
    BARS_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    symbol: str
    period: int
    bars: _containers.RepeatedCompositeFieldContainer[MT4Kline]
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., symbol: _Optional[str] = ..., period: _Optional[int] = ..., bars: _Optional[_Iterable[_Union[MT4Kline, _Mapping]]] = ...) -> None: ...
