import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class GetPendingRequestRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class GetPendingRequestResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "request")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    REQUEST_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    request: _common_pb2.MT4RequestInfo
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., request: _Optional[_Union[_common_pb2.MT4RequestInfo, _Mapping]] = ...) -> None: ...

class ConfirmRequestRequest(_message.Message):
    __slots__ = ("id", "price", "requote", "prices")
    ID_FIELD_NUMBER: _ClassVar[int]
    PRICE_FIELD_NUMBER: _ClassVar[int]
    REQUOTE_FIELD_NUMBER: _ClassVar[int]
    PRICES_FIELD_NUMBER: _ClassVar[int]
    id: int
    price: float
    requote: bool
    prices: _containers.RepeatedScalarFieldContainer[float]
    def __init__(self, id: _Optional[int] = ..., price: _Optional[float] = ..., requote: bool = ..., prices: _Optional[_Iterable[float]] = ...) -> None: ...

class ConfirmRequestResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ...) -> None: ...

class RejectRequestRequest(_message.Message):
    __slots__ = ("id",)
    ID_FIELD_NUMBER: _ClassVar[int]
    id: int
    def __init__(self, id: _Optional[int] = ...) -> None: ...

class RejectRequestResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ...) -> None: ...

class ResetRequestRequest(_message.Message):
    __slots__ = ("id",)
    ID_FIELD_NUMBER: _ClassVar[int]
    id: int
    def __init__(self, id: _Optional[int] = ...) -> None: ...

class ResetRequestResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ...) -> None: ...

class StreamRequestsRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class DealerRequestEvent(_message.Message):
    __slots__ = ("event_type", "request")
    EVENT_TYPE_FIELD_NUMBER: _ClassVar[int]
    REQUEST_FIELD_NUMBER: _ClassVar[int]
    event_type: int
    request: _common_pb2.MT4RequestInfo
    def __init__(self, event_type: _Optional[int] = ..., request: _Optional[_Union[_common_pb2.MT4RequestInfo, _Mapping]] = ...) -> None: ...
