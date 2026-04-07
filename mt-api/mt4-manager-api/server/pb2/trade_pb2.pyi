import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class PlaceOrderRequest(_message.Message):
    __slots__ = ("login", "symbol", "cmd", "volume", "price", "sl", "tp", "comment", "expiration", "magic")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    SYMBOL_FIELD_NUMBER: _ClassVar[int]
    CMD_FIELD_NUMBER: _ClassVar[int]
    VOLUME_FIELD_NUMBER: _ClassVar[int]
    PRICE_FIELD_NUMBER: _ClassVar[int]
    SL_FIELD_NUMBER: _ClassVar[int]
    TP_FIELD_NUMBER: _ClassVar[int]
    COMMENT_FIELD_NUMBER: _ClassVar[int]
    EXPIRATION_FIELD_NUMBER: _ClassVar[int]
    MAGIC_FIELD_NUMBER: _ClassVar[int]
    login: int
    symbol: str
    cmd: int
    volume: int
    price: float
    sl: float
    tp: float
    comment: str
    expiration: int
    magic: int
    def __init__(self, login: _Optional[int] = ..., symbol: _Optional[str] = ..., cmd: _Optional[int] = ..., volume: _Optional[int] = ..., price: _Optional[float] = ..., sl: _Optional[float] = ..., tp: _Optional[float] = ..., comment: _Optional[str] = ..., expiration: _Optional[int] = ..., magic: _Optional[int] = ...) -> None: ...

class PlaceOrderResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "order")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ORDER_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    order: int
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., order: _Optional[int] = ...) -> None: ...

class CloseOrderRequest(_message.Message):
    __slots__ = ("login", "order", "volume", "price", "comment")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    ORDER_FIELD_NUMBER: _ClassVar[int]
    VOLUME_FIELD_NUMBER: _ClassVar[int]
    PRICE_FIELD_NUMBER: _ClassVar[int]
    COMMENT_FIELD_NUMBER: _ClassVar[int]
    login: int
    order: int
    volume: int
    price: float
    comment: str
    def __init__(self, login: _Optional[int] = ..., order: _Optional[int] = ..., volume: _Optional[int] = ..., price: _Optional[float] = ..., comment: _Optional[str] = ...) -> None: ...

class CloseOrderResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "order")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ORDER_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    order: int
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., order: _Optional[int] = ...) -> None: ...

class CloseAllOrdersRequest(_message.Message):
    __slots__ = ("login", "symbol", "cmd", "price", "comment")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    SYMBOL_FIELD_NUMBER: _ClassVar[int]
    CMD_FIELD_NUMBER: _ClassVar[int]
    PRICE_FIELD_NUMBER: _ClassVar[int]
    COMMENT_FIELD_NUMBER: _ClassVar[int]
    login: int
    symbol: str
    cmd: int
    price: float
    comment: str
    def __init__(self, login: _Optional[int] = ..., symbol: _Optional[str] = ..., cmd: _Optional[int] = ..., price: _Optional[float] = ..., comment: _Optional[str] = ...) -> None: ...

class CloseAllOrdersResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "total", "closed", "failed", "failed_orders")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    TOTAL_FIELD_NUMBER: _ClassVar[int]
    CLOSED_FIELD_NUMBER: _ClassVar[int]
    FAILED_FIELD_NUMBER: _ClassVar[int]
    FAILED_ORDERS_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    total: int
    closed: int
    failed: int
    failed_orders: _containers.RepeatedScalarFieldContainer[int]
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., total: _Optional[int] = ..., closed: _Optional[int] = ..., failed: _Optional[int] = ..., failed_orders: _Optional[_Iterable[int]] = ...) -> None: ...

class ModifyOrderRequest(_message.Message):
    __slots__ = ("login", "order", "price", "sl", "tp", "expiration")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    ORDER_FIELD_NUMBER: _ClassVar[int]
    PRICE_FIELD_NUMBER: _ClassVar[int]
    SL_FIELD_NUMBER: _ClassVar[int]
    TP_FIELD_NUMBER: _ClassVar[int]
    EXPIRATION_FIELD_NUMBER: _ClassVar[int]
    login: int
    order: int
    price: float
    sl: float
    tp: float
    expiration: int
    def __init__(self, login: _Optional[int] = ..., order: _Optional[int] = ..., price: _Optional[float] = ..., sl: _Optional[float] = ..., tp: _Optional[float] = ..., expiration: _Optional[int] = ...) -> None: ...

class ModifyOrderResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ...) -> None: ...

class DeleteOrderRequest(_message.Message):
    __slots__ = ("login", "order")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    ORDER_FIELD_NUMBER: _ClassVar[int]
    login: int
    order: int
    def __init__(self, login: _Optional[int] = ..., order: _Optional[int] = ...) -> None: ...

class DeleteOrderResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ...) -> None: ...

class DepositRequest(_message.Message):
    __slots__ = ("login", "amount", "comment")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_FIELD_NUMBER: _ClassVar[int]
    COMMENT_FIELD_NUMBER: _ClassVar[int]
    login: int
    amount: float
    comment: str
    def __init__(self, login: _Optional[int] = ..., amount: _Optional[float] = ..., comment: _Optional[str] = ...) -> None: ...

class DepositResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "order")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ORDER_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    order: int
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., order: _Optional[int] = ...) -> None: ...

class WithdrawRequest(_message.Message):
    __slots__ = ("login", "amount", "comment")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_FIELD_NUMBER: _ClassVar[int]
    COMMENT_FIELD_NUMBER: _ClassVar[int]
    login: int
    amount: float
    comment: str
    def __init__(self, login: _Optional[int] = ..., amount: _Optional[float] = ..., comment: _Optional[str] = ...) -> None: ...

class WithdrawResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "order")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ORDER_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    order: int
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., order: _Optional[int] = ...) -> None: ...

class CreditInRequest(_message.Message):
    __slots__ = ("login", "amount", "comment")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_FIELD_NUMBER: _ClassVar[int]
    COMMENT_FIELD_NUMBER: _ClassVar[int]
    login: int
    amount: float
    comment: str
    def __init__(self, login: _Optional[int] = ..., amount: _Optional[float] = ..., comment: _Optional[str] = ...) -> None: ...

class CreditInResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "order")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ORDER_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    order: int
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., order: _Optional[int] = ...) -> None: ...

class CreditOutRequest(_message.Message):
    __slots__ = ("login", "amount", "comment")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_FIELD_NUMBER: _ClassVar[int]
    COMMENT_FIELD_NUMBER: _ClassVar[int]
    login: int
    amount: float
    comment: str
    def __init__(self, login: _Optional[int] = ..., amount: _Optional[float] = ..., comment: _Optional[str] = ...) -> None: ...

class CreditOutResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "order")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ORDER_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    order: int
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., order: _Optional[int] = ...) -> None: ...

class TradeTransactionRequest(_message.Message):
    __slots__ = ("trans",)
    TRANS_FIELD_NUMBER: _ClassVar[int]
    trans: _common_pb2.MT4TradeTransaction
    def __init__(self, trans: _Optional[_Union[_common_pb2.MT4TradeTransaction, _Mapping]] = ...) -> None: ...

class TradeTransactionResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "order")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ORDER_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    order: int
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., order: _Optional[int] = ...) -> None: ...
