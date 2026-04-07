import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class CreateUserRequest(_message.Message):
    __slots__ = ("group", "name", "email", "phone", "country", "city", "address", "leverage", "agent_account", "comment", "password", "password_inv")
    GROUP_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    EMAIL_FIELD_NUMBER: _ClassVar[int]
    PHONE_FIELD_NUMBER: _ClassVar[int]
    COUNTRY_FIELD_NUMBER: _ClassVar[int]
    CITY_FIELD_NUMBER: _ClassVar[int]
    ADDRESS_FIELD_NUMBER: _ClassVar[int]
    LEVERAGE_FIELD_NUMBER: _ClassVar[int]
    AGENT_ACCOUNT_FIELD_NUMBER: _ClassVar[int]
    COMMENT_FIELD_NUMBER: _ClassVar[int]
    PASSWORD_FIELD_NUMBER: _ClassVar[int]
    PASSWORD_INV_FIELD_NUMBER: _ClassVar[int]
    group: str
    name: str
    email: str
    phone: str
    country: str
    city: str
    address: str
    leverage: int
    agent_account: int
    comment: str
    password: str
    password_inv: str
    def __init__(self, group: _Optional[str] = ..., name: _Optional[str] = ..., email: _Optional[str] = ..., phone: _Optional[str] = ..., country: _Optional[str] = ..., city: _Optional[str] = ..., address: _Optional[str] = ..., leverage: _Optional[int] = ..., agent_account: _Optional[int] = ..., comment: _Optional[str] = ..., password: _Optional[str] = ..., password_inv: _Optional[str] = ...) -> None: ...

class CreateUserResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg", "login")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    login: int
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ..., login: _Optional[int] = ...) -> None: ...

class UpdateUserRequest(_message.Message):
    __slots__ = ("user",)
    USER_FIELD_NUMBER: _ClassVar[int]
    user: _common_pb2.MT4User
    def __init__(self, user: _Optional[_Union[_common_pb2.MT4User, _Mapping]] = ...) -> None: ...

class UpdateUserResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ...) -> None: ...

class DeleteUserRequest(_message.Message):
    __slots__ = ("login",)
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    login: int
    def __init__(self, login: _Optional[int] = ...) -> None: ...

class DeleteUserResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ...) -> None: ...

class SetPasswordRequest(_message.Message):
    __slots__ = ("login", "password", "is_investor")
    LOGIN_FIELD_NUMBER: _ClassVar[int]
    PASSWORD_FIELD_NUMBER: _ClassVar[int]
    IS_INVESTOR_FIELD_NUMBER: _ClassVar[int]
    login: int
    password: str
    is_investor: bool
    def __init__(self, login: _Optional[int] = ..., password: _Optional[str] = ..., is_investor: bool = ...) -> None: ...

class SetPasswordResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ...) -> None: ...

class AdmDeleteOrderRequest(_message.Message):
    __slots__ = ("tickets",)
    TICKETS_FIELD_NUMBER: _ClassVar[int]
    tickets: _containers.RepeatedScalarFieldContainer[int]
    def __init__(self, tickets: _Optional[_Iterable[int]] = ...) -> None: ...

class AdmDeleteOrderResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ...) -> None: ...

class AdmModifyOrderRequest(_message.Message):
    __slots__ = ("order",)
    ORDER_FIELD_NUMBER: _ClassVar[int]
    order: _common_pb2.MT4Trade
    def __init__(self, order: _Optional[_Union[_common_pb2.MT4Trade, _Mapping]] = ...) -> None: ...

class AdmModifyOrderResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ...) -> None: ...

class CheckBalanceRequest(_message.Message):
    __slots__ = ("group",)
    GROUP_FIELD_NUMBER: _ClassVar[int]
    group: str
    def __init__(self, group: _Optional[str] = ...) -> None: ...

class CheckBalanceResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ...) -> None: ...

class FixBalanceRequest(_message.Message):
    __slots__ = ("group",)
    GROUP_FIELD_NUMBER: _ClassVar[int]
    group: str
    def __init__(self, group: _Optional[str] = ...) -> None: ...

class FixBalanceResponse(_message.Message):
    __slots__ = ("ret_code", "ret_msg")
    RET_CODE_FIELD_NUMBER: _ClassVar[int]
    RET_MSG_FIELD_NUMBER: _ClassVar[int]
    ret_code: int
    ret_msg: str
    def __init__(self, ret_code: _Optional[int] = ..., ret_msg: _Optional[str] = ...) -> None: ...
