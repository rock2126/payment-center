"""MT4 Manager API Python 封装 (ctypes)

通过 ctypes 调用 MT4 Manager DLL (mtmanapi.dll / mtmanapi64.dll) 的 C++
虚函数接口 CManagerInterface。

# 工作原理
MT4 Manager API 是一个 COM-style 的纯虚接口:
  CManagerInterface* pMgr = MtManCreate(...)
  pMgr->Connect("server:port")            // vtable[7] on x86
  pMgr->Login(login, password)            // vtable[10]
  pMgr->TradeTransaction(&trans, NULL)    // vtable[N]
  pMgr->Release()                         // vtable[2]

每个虚函数在 vtable 中的位置固定, 本文件使用常量索引.

# 平台要求
  - Windows (DLL 只在 Windows 可运行)
  - 32-bit Python 搭配 mtmanapi.dll
  - 或 64-bit Python 搭配 mtmanapi64.dll
  - 也可在 Windows Docker 容器内运行

# 获取 DLL
  DLL 随 MetaTrader 4 Server 分发, 位于 Server 安装目录的 \\api\\ 子目录.

# vtable 索引
  基于 MT4ManagerAPI.h build 1270 (最新版本之一).
  如果使用不同版本可能需要调整索引.

环境变量:
  MT4_DLL_PATH: DLL 完整路径, 默认搜索顺序:
    - ./mtmanapi64.dll (当前目录 x64)
    - ./mtmanapi.dll   (当前目录 x86)
    - C:/MT4/api/mtmanapi64.dll
"""
import ctypes
import logging
import os
import platform
import sys
import threading
from contextlib import contextmanager
from typing import List, Optional, Tuple

from mt4_types import (
    TradeTransInfo, TradeRecord, UserRecord, ConSymbol, ConGroup,
    MarginLevel, RequestInfo, OnlineRecord, ConManager,
    RateInfo, ChartInfo,
    RET_OK, RET_ERROR, RET_OK_NONE,
    TRANS_ADD, TRANS_DELETE, TRANS_UPDATE,
    decode_bytes, encode_str,
)

logger = logging.getLogger(__name__)

# ==================== 平台检测 ====================

IS_WINDOWS = platform.system() == 'Windows'
IS_64BIT = sys.maxsize > 2**32

if IS_WINDOWS:
    # Windows 下使用 __stdcall 调用约定
    FUNCTYPE = ctypes.WINFUNCTYPE
else:
    # 非 Windows 环境: 仅用于测试/开发, 实际 DLL 无法运行
    FUNCTYPE = ctypes.CFUNCTYPE
    logger.warning("Not running on Windows — MT4 DLL will not be available. Mock mode only.")


# ==================== vtable 索引常量 (MT4ManagerAPI.h build 1270) ====================
# CManagerInterface 方法 vtable 序号 (从0开始)

# --- 基础 ---
VI_QUERY_INTERFACE         = 0
VI_ADDREF                  = 1
VI_RELEASE                 = 2
VI_MEM_FREE                = 3
VI_ERROR_DESCRIPTION       = 4
VI_WORKING_DIRECTORY       = 5
VI_LICENSE_CHECK           = 6

# --- 连接 ---
VI_CONNECT                 = 7
VI_DISCONNECT              = 8
VI_IS_CONNECTED            = 9
VI_LOGIN                   = 10
VI_LOGIN_SECURED           = 11
VI_KEYS_SEND               = 12
VI_PING                    = 13
VI_PASSWORD_CHANGE         = 14
VI_MANAGER_RIGHTS          = 15
VI_SERVER_TIME             = 16
VI_SERVER_TIME_MSC         = 17    # build 1270+ 新增

# --- 服务器管理 ---
VI_SRV_RESTART             = 18
VI_SRV_CHARTS_SYNC         = 19
VI_SRV_LIVEUPDATE_START    = 20
VI_SRV_FEEDS_RESTART       = 21
VI_EXTERNAL_COMMAND        = 22

# --- 配置 (CfgRequest*) ---
VI_CFG_REQUEST_COMMON      = 23
VI_CFG_UPDATE_COMMON       = 24
VI_CFG_REQUEST_PLUGINS     = 25
VI_CFG_UPDATE_PLUGINS      = 26
VI_CFG_DELETE_PLUGINS      = 27
VI_CFG_REQUEST_ACCESS      = 28
VI_CFG_UPDATE_ACCESS       = 29
VI_CFG_DELETE_ACCESS       = 30
VI_CFG_SHIFT_ACCESS        = 31
VI_CFG_REQUEST_DATASERVER  = 32
VI_CFG_UPDATE_DATASERVER   = 33
VI_CFG_DELETE_DATASERVER   = 34
VI_CFG_SHIFT_DATASERVER    = 35
VI_CFG_REQUEST_MANAGER     = 36    # ConManager 配置
VI_CFG_UPDATE_MANAGER      = 37
VI_CFG_DELETE_MANAGER      = 38
VI_CFG_SHIFT_MANAGER       = 39
VI_CFG_REQUEST_GROUP       = 40    # 组配置
VI_CFG_UPDATE_GROUP        = 41
VI_CFG_DELETE_GROUP        = 42
VI_CFG_SHIFT_GROUP         = 43
VI_CFG_REQUEST_SYMBOL      = 44
VI_CFG_UPDATE_SYMBOL       = 45
VI_CFG_DELETE_SYMBOL       = 46
VI_CFG_SHIFT_SYMBOL        = 47

# --- 服务器性能 & Feed ---
VI_SRV_FEEDERS             = 48
VI_SRV_FEEDER_LOG          = 49
VI_PERFORMANCE_REQUEST     = 50
VI_SERVER_LOGS             = 51

# --- Chart (历史K线) ---
VI_CHART_REQUEST           = 52
VI_CHART_ADD               = 53
VI_CHART_UPDATE            = 54
VI_CHART_DELETE            = 55

# --- Backup ---
VI_BACKUP_INFO_USERS       = 56
VI_BACKUP_INFO_ORDERS      = 57
VI_BACKUP_REQUEST_USERS    = 58
VI_BACKUP_REQUEST_ORDERS   = 59
VI_BACKUP_RESTORE_USERS    = 60
VI_BACKUP_RESTORE_ORDERS   = 61

# --- Admin 用户/订单 ---
VI_ADM_USERS_REQUEST       = 62
VI_ADM_TRADES_REQUEST      = 63
VI_ADM_TRADES_DELETE       = 64
VI_ADM_TRADE_RECORD_MODIFY = 65
VI_ADM_BALANCE_CHECK       = 66
VI_ADM_BALANCE_FIX         = 67

# --- Pumping ---
VI_PUMPING_SWITCH          = 68
VI_PUMPING_SWITCH_EX       = 69

# --- Symbol ---
VI_SYMBOLS_REFRESH         = 70
VI_SYMBOLS_GET_ALL         = 71
VI_SYMBOL_GET              = 72   # By name
VI_SYMBOL_ADD              = 73
VI_SYMBOL_HIDE             = 74
VI_SYMBOL_INFO_GET         = 75
VI_SYMBOL_CHANGE           = 76
VI_SYMBOL_SEND_TICK        = 77
VI_SYMBOLS_GROUP_GET       = 78

# --- 用户 ---
VI_GROUPS_REQUEST          = 79
VI_GROUPS_GET              = 80   # pumping
VI_GROUP_RECORD_GET        = 81   # pumping
VI_USERS_REQUEST           = 82
VI_USER_RECORDS_REQUEST    = 83
VI_USER_RECORD_NEW         = 84
VI_USER_RECORD_UPDATE      = 85
VI_USERS_GROUP_OP          = 86
VI_USER_PASSWORD_CHECK     = 87
VI_USER_PASSWORD_SET       = 88
VI_USERS_GET               = 89   # pumping
VI_USER_RECORD_GET         = 90   # pumping
VI_USERS_SYNC_START        = 91
VI_USERS_SYNC_READ         = 92
VI_USERS_SNAPSHOT          = 93
VI_ONLINE_REQUEST          = 94
VI_ONLINE_GET              = 95   # pumping
VI_ONLINE_RECORD_GET       = 96   # pumping

# --- 交易 ---
VI_TRADES_REQUEST          = 97
VI_TRADE_RECORDS_REQUEST   = 98
VI_TRADES_USER_HISTORY     = 99
VI_TRADE_TRANSACTION       = 100
VI_TRADE_CHECK_STOPS       = 101
VI_TRADE_CLEAR_ROLLBACK    = 102
VI_TRADES_GET              = 103  # pumping
VI_TRADE_RECORD_GET        = 104  # pumping
VI_TRADES_GET_BY_SYMBOL    = 105  # pumping
VI_TRADES_GET_BY_LOGIN     = 106  # pumping
VI_TRADES_GET_BY_MARKET    = 107  # pumping
VI_TRADES_SNAPSHOT         = 108
VI_TRADE_CALC_PROFIT       = 109

# --- Dealer ---
VI_DEALER_SWITCH           = 110
VI_DEALER_REQUEST_GET      = 111
VI_DEALER_SEND             = 112
VI_DEALER_REJECT           = 113
VI_DEALER_RESET            = 114

# --- 报表 ---
VI_REPORTS_REQUEST         = 115
VI_DAILY_REPORTS_REQUEST   = 116
VI_SUMMARY_GET_ALL         = 117
VI_SUMMARY_GET             = 118
VI_SUMMARY_GET_BY_COUNT    = 119
VI_SUMMARY_GET_BY_TYPE     = 120
VI_EXPOSURE_GET            = 121
VI_EXPOSURE_VALUE_GET      = 122

# --- Margin ---
VI_MARGINS_GET             = 123
VI_MARGIN_LEVEL_GET        = 124

# --- 杂项 ---
VI_TICK_INFO_LAST          = 125
VI_SYMBOL_INFO_UPDATED     = 126
VI_BYTES_SENT              = 127
VI_BYTES_RECEIVED          = 128
VI_LOGS_OUT                = 129
VI_LOGS_MODE               = 130
VI_MAILS_REQUEST           = 131
VI_MAIL_SEND               = 132
VI_NEWS_GET                = 133
VI_NEWS_TOTAL              = 134
VI_NEWS_TOPIC_GET          = 135
VI_NEWS_BODY_REQUEST       = 136
VI_NEWS_BODY_GET           = 137
VI_NEWS_SEND               = 138
VI_JOURNAL_REQUEST         = 139
VI_REQUESTS_GET            = 140  # pumping
VI_REQUEST_INFO_GET        = 141  # pumping
VI_PLUGINS_GET             = 142  # pumping
VI_PLUGIN_PARAM_GET        = 143  # pumping
VI_PLUGIN_UPDATE           = 144


# ==================== DLL 加载 ====================

def _find_dll() -> Optional[str]:
    """查找 MT4 Manager DLL"""
    # 1. 优先使用环境变量
    path = os.environ.get("MT4_DLL_PATH")
    if path and os.path.exists(path):
        return path

    search_paths = []
    if IS_64BIT:
        search_paths += [
            "mtmanapi64.dll",
            os.path.join(os.path.dirname(__file__), "mtmanapi64.dll"),
            r"C:\MT4\api\mtmanapi64.dll",
            r"C:\Program Files\MetaTrader 4 Server\api\mtmanapi64.dll",
        ]
    search_paths += [
        "mtmanapi.dll",
        os.path.join(os.path.dirname(__file__), "mtmanapi.dll"),
        r"C:\MT4\api\mtmanapi.dll",
        r"C:\Program Files\MetaTrader 4 Server\api\mtmanapi.dll",
    ]

    for p in search_paths:
        if os.path.exists(p):
            logger.info("Found MT4 DLL: %s", p)
            return p
    return None


def _load_dll(dll_path: str):
    """加载 DLL, 返回 ctypes.CDLL 实例"""
    if not IS_WINDOWS:
        raise RuntimeError("MT4 Manager DLL only runs on Windows")
    dll = ctypes.WinDLL(dll_path)
    logger.info("Loaded MT4 Manager DLL: %s", dll_path)
    return dll


# ==================== MT4 连接封装 ====================

class MT4ManagerConnection:
    """单个 MT4 Manager API 连接
    
    封装对 CManagerInterface 的访问:
    - 加载 DLL (仅一次)
    - 创建/释放 interface 实例
    - 提供所有 Manager API 方法
    """

    _dll = None
    _dll_lock = threading.Lock()

    @classmethod
    def _get_dll(cls):
        if cls._dll is None:
            with cls._dll_lock:
                if cls._dll is None:
                    dll_path = _find_dll()
                    if not dll_path:
                        raise FileNotFoundError(
                            "MT4 Manager DLL not found. "
                            "Set MT4_DLL_PATH or place mtmanapi64.dll in the working directory."
                        )
                    cls._dll = _load_dll(dll_path)
        return cls._dll

    def __init__(self):
        self._ptr = None       # CManagerInterface* (as c_void_p)
        self._vtable = None    # vtable pointer
        self._lock = threading.Lock()
        self._connected = False
        self._logged_in = False

    def create(self):
        """调用 MtManCreate, 创建 CManagerInterface 实例"""
        dll = self._get_dll()
        # MtManCreate 签名: CManagerInterface* __stdcall MtManCreate(int version)
        if IS_WINDOWS:
            MtManCreate = ctypes.WINFUNCTYPE(ctypes.c_void_p, ctypes.c_int)(
                ("MtManCreate", dll)
            )
        else:
            MtManCreate = dll.MtManCreate
            MtManCreate.restype = ctypes.c_void_p
            MtManCreate.argtypes = [ctypes.c_int]

        ptr = MtManCreate(0)  # version=0 = latest
        if not ptr:
            raise RuntimeError("MtManCreate returned NULL - DLL版本不兼容或授权无效")
        self._ptr = ptr
        # 读取 vtable 指针 (ptr[0] 是 vtable 指针)
        vtable_pp = ctypes.cast(ptr, ctypes.POINTER(ctypes.c_void_p))
        self._vtable = vtable_pp[0]
        logger.debug("MT4 CManagerInterface created: ptr=0x%x vtable=0x%x", ptr, self._vtable)

    def _call(self, vi: int, restype, *args, argtypes=()):
        """通过 vtable 调用虚函数
        
        vi: vtable 索引
        restype: 返回值 ctypes 类型
        args: 调用参数 (第一个参数永远是 self._ptr, 不需要传)
        argtypes: 参数类型列表 (不含 self 指针)
        """
        vtable_ptr = ctypes.cast(self._vtable, ctypes.POINTER(ctypes.c_void_p))
        func_addr = vtable_ptr[vi]
        proto = FUNCTYPE(restype, ctypes.c_void_p, *argtypes)
        fn = proto(func_addr)
        return fn(self._ptr, *args)

    # ---- 基础 ----

    def release(self):
        """释放 CManagerInterface 实例"""
        if self._ptr:
            try:
                self._call(VI_RELEASE, ctypes.c_uint)
            except Exception as e:
                logger.warning("Release error: %s", e)
            self._ptr = None
            self._vtable = None
        self._connected = False
        self._logged_in = False

    def mem_free(self, ptr):
        """释放 API 分配的内存"""
        self._call(VI_MEM_FREE, None, ptr, argtypes=(ctypes.c_void_p,))

    def error_description(self, code: int) -> str:
        """获取错误码的文字描述"""
        res = self._call(VI_ERROR_DESCRIPTION, ctypes.c_char_p,
                         ctypes.c_int(code), argtypes=(ctypes.c_int,))
        if res:
            return decode_bytes(res)
        return f"Error {code}"

    def working_directory(self, path: str) -> int:
        """设置工作目录 (存储品种配置、日志等)"""
        return self._call(VI_WORKING_DIRECTORY, ctypes.c_int,
                          path.encode(), argtypes=(ctypes.c_char_p,))

    # ---- 连接 ----

    def connect(self, server: str) -> int:
        """连接到 MT4 服务器
        
        server: "host:port" 格式, 默认端口 443
        """
        ret = self._call(VI_CONNECT, ctypes.c_int,
                         server.encode(), argtypes=(ctypes.c_char_p,))
        if ret == RET_OK:
            self._connected = True
        return ret

    def disconnect(self):
        """断开连接"""
        self._call(VI_DISCONNECT, None)
        self._connected = False
        self._logged_in = False

    def is_connected(self) -> bool:
        """检查连接状态"""
        ret = self._call(VI_IS_CONNECTED, ctypes.c_int)
        return ret != 0

    def login(self, login: int, password: str) -> int:
        """登录认证"""
        ret = self._call(VI_LOGIN, ctypes.c_int,
                         ctypes.c_int(login), password.encode(),
                         argtypes=(ctypes.c_int, ctypes.c_char_p))
        if ret == RET_OK:
            self._logged_in = True
        return ret

    def ping(self) -> int:
        """发送 ping 维持连接"""
        return self._call(VI_PING, ctypes.c_int)

    def password_change(self, password: str, investor: bool = False) -> int:
        """更改 Manager 账号密码"""
        return self._call(VI_PASSWORD_CHANGE, ctypes.c_int,
                          password.encode(), ctypes.c_int(1 if investor else 0),
                          argtypes=(ctypes.c_char_p, ctypes.c_int))

    def manager_rights(self) -> Optional[ConManager]:
        """获取当前 Manager 权限"""
        ptr = self._call(VI_MANAGER_RIGHTS, ctypes.c_void_p)
        if not ptr:
            return None
        return ctypes.cast(ptr, ctypes.POINTER(ConManager)).contents

    def server_time(self) -> int:
        """获取服务器时间 (unix timestamp)"""
        return self._call(VI_SERVER_TIME, ctypes.c_int)

    # ---- 用户操作 ----

    def users_request(self) -> List[UserRecord]:
        """获取全部用户记录"""
        total = ctypes.c_int(0)
        ptr = self._call(VI_USERS_REQUEST, ctypes.c_void_p,
                         ctypes.byref(total),
                         argtypes=(ctypes.POINTER(ctypes.c_int),))
        return self._read_array(ptr, UserRecord, total.value)

    def user_records_request(self, logins: List[int]) -> List[UserRecord]:
        """按 login 列表批量获取用户记录"""
        arr = (ctypes.c_int * len(logins))(*logins)
        total = ctypes.c_int(0)
        ptr = self._call(VI_USER_RECORDS_REQUEST, ctypes.c_void_p,
                         arr, ctypes.c_int(len(logins)), ctypes.byref(total),
                         argtypes=(ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_int)))
        return self._read_array(ptr, UserRecord, total.value)

    def user_record_new(self, record: UserRecord) -> int:
        """创建新用户
        
        成功后 record.login 会被填入新账户号
        """
        return self._call(VI_USER_RECORD_NEW, ctypes.c_int,
                          ctypes.byref(record),
                          argtypes=(ctypes.c_void_p,))

    def user_record_update(self, record: UserRecord) -> int:
        """更新用户记录"""
        return self._call(VI_USER_RECORD_UPDATE, ctypes.c_int,
                          ctypes.byref(record),
                          argtypes=(ctypes.c_void_p,))

    def user_password_set(self, login: int, password: str, investor: bool = False) -> int:
        """设置用户密码"""
        return self._call(VI_USER_PASSWORD_SET, ctypes.c_int,
                          ctypes.c_int(login), password.encode(), ctypes.c_int(1 if investor else 0),
                          argtypes=(ctypes.c_int, ctypes.c_char_p, ctypes.c_int))

    def users_get(self) -> List[UserRecord]:
        """获取全部用户 (Pumping 模式)"""
        total = ctypes.c_int(0)
        ptr = self._call(VI_USERS_GET, ctypes.c_void_p,
                         ctypes.byref(total),
                         argtypes=(ctypes.POINTER(ctypes.c_int),))
        return self._read_array(ptr, UserRecord, total.value)

    def user_record_get(self, login: int) -> Optional[UserRecord]:
        """获取单个用户 (Pumping 模式)"""
        ptr = self._call(VI_USER_RECORD_GET, ctypes.c_void_p,
                         ctypes.c_int(login),
                         argtypes=(ctypes.c_int,))
        if not ptr:
            return None
        return ctypes.cast(ptr, ctypes.POINTER(UserRecord)).contents

    # ---- 交易操作 ----

    def trade_transaction(self, trans: TradeTransInfo) -> Tuple[int, int]:
        """执行交易指令
        
        Returns:
            (ret_code, ticket) - ticket 在 trans.order 中返回
        """
        ret = self._call(VI_TRADE_TRANSACTION, ctypes.c_int,
                         ctypes.byref(trans), ctypes.c_void_p(0),
                         argtypes=(ctypes.c_void_p, ctypes.c_void_p))
        return ret, trans.order

    def trades_request(self) -> List[TradeRecord]:
        """获取全部开仓订单"""
        total = ctypes.c_int(0)
        ptr = self._call(VI_TRADES_REQUEST, ctypes.c_void_p,
                         ctypes.byref(total),
                         argtypes=(ctypes.POINTER(ctypes.c_int),))
        return self._read_array(ptr, TradeRecord, total.value)

    def trade_records_request(self, tickets: List[int]) -> List[TradeRecord]:
        """按 ticket 列表获取订单"""
        arr = (ctypes.c_int * len(tickets))(*tickets)
        total = ctypes.c_int(0)
        ptr = self._call(VI_TRADE_RECORDS_REQUEST, ctypes.c_void_p,
                         arr, ctypes.c_int(len(tickets)), ctypes.byref(total),
                         argtypes=(ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_int)))
        return self._read_array(ptr, TradeRecord, total.value)

    def trades_user_history(self, login: int, from_time: int, to_time: int) -> List[TradeRecord]:
        """获取账户历史订单"""
        total = ctypes.c_int(0)
        ptr = self._call(VI_TRADES_USER_HISTORY, ctypes.c_void_p,
                         ctypes.c_int(login), ctypes.c_int(from_time), ctypes.c_int(to_time),
                         ctypes.byref(total),
                         argtypes=(ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int)))
        return self._read_array(ptr, TradeRecord, total.value)

    def trades_get(self) -> List[TradeRecord]:
        """获取全部开仓 (Pumping 模式)"""
        total = ctypes.c_int(0)
        ptr = self._call(VI_TRADES_GET, ctypes.c_void_p,
                         ctypes.byref(total),
                         argtypes=(ctypes.POINTER(ctypes.c_int),))
        return self._read_array(ptr, TradeRecord, total.value)

    def trades_get_by_login(self, login: int, group: str) -> List[TradeRecord]:
        """获取账户开仓 (Pumping 模式)"""
        total = ctypes.c_int(0)
        ptr = self._call(VI_TRADES_GET_BY_LOGIN, ctypes.c_void_p,
                         ctypes.c_int(login), group.encode(), ctypes.byref(total),
                         argtypes=(ctypes.c_int, ctypes.c_char_p, ctypes.POINTER(ctypes.c_int)))
        return self._read_array(ptr, TradeRecord, total.value)

    def trade_record_get(self, ticket: int) -> Optional[TradeRecord]:
        """获取单个订单 (Pumping 模式)"""
        ptr = self._call(VI_TRADE_RECORD_GET, ctypes.c_void_p,
                         ctypes.c_int(ticket),
                         argtypes=(ctypes.c_int,))
        if not ptr:
            return None
        return ctypes.cast(ptr, ctypes.POINTER(TradeRecord)).contents

    def adm_trades_request(self, group_or_login: str, open_only: bool = True) -> List[TradeRecord]:
        """Admin: 获取订单 (按组名/账户号查询)
        open_only=True: 仅返回开仓订单; False: 包含历史订单
        C++ 签名: AdmTradesRequest(LPCSTR group, const int open_only, int *total)
        """
        total = ctypes.c_int(0)
        ptr = self._call(VI_ADM_TRADES_REQUEST, ctypes.c_void_p,
                         group_or_login.encode(),
                         ctypes.c_int(1 if open_only else 0),
                         ctypes.byref(total),
                         argtypes=(ctypes.c_char_p, ctypes.c_int, ctypes.POINTER(ctypes.c_int)))
        return self._read_array(ptr, TradeRecord, total.value)

    def adm_trades_delete(self, tickets: List[int]) -> int:
        """Admin: 删除订单"""
        arr = (ctypes.c_int * (len(tickets) + 1))(*tickets, 0)  # NULL terminated
        return self._call(VI_ADM_TRADES_DELETE, ctypes.c_int,
                          arr, argtypes=(ctypes.c_void_p,))

    def adm_trade_record_modify(self, record: TradeRecord) -> int:
        """Admin: 修改订单记录"""
        return self._call(VI_ADM_TRADE_RECORD_MODIFY, ctypes.c_int,
                          ctypes.byref(record),
                          argtypes=(ctypes.c_void_p,))

    def adm_users_request(self, group_or_login: str) -> List[UserRecord]:
        """Admin: 获取用户 (按组/账户)"""
        total = ctypes.c_int(0)
        ptr = self._call(VI_ADM_USERS_REQUEST, ctypes.c_void_p,
                         group_or_login.encode(), ctypes.byref(total),
                         argtypes=(ctypes.c_char_p, ctypes.POINTER(ctypes.c_int)))
        return self._read_array(ptr, UserRecord, total.value)

    def adm_balance_check(self, logins: List[int]) -> int:
        """Admin: 校验余额一致性 (历史遗留接口)
        C++ 签名: AdmBalanceCheckObsolete(int *logins, int *total)
        """
        arr = (ctypes.c_int * len(logins))(*logins)
        total = ctypes.c_int(len(logins))
        return self._call(VI_ADM_BALANCE_CHECK, ctypes.c_int,
                          arr, ctypes.byref(total),
                          argtypes=(ctypes.c_void_p, ctypes.POINTER(ctypes.c_int)))

    def adm_balance_fix(self, logins: List[int]) -> int:
        """Admin: 修正余额 (重新计算指定账户的余额)
        C++ 签名: AdmBalanceFix(const int *logins, const int total)
        """
        arr = (ctypes.c_int * len(logins))(*logins)
        return self._call(VI_ADM_BALANCE_FIX, ctypes.c_int,
                          arr, ctypes.c_int(len(logins)),
                          argtypes=(ctypes.c_void_p, ctypes.c_int))

    # ---- 品种 ----

    def symbols_refresh(self) -> int:
        """刷新品种列表 (从服务器下载)"""
        return self._call(VI_SYMBOLS_REFRESH, ctypes.c_int)

    def symbols_get_all(self) -> List[ConSymbol]:
        """获取全部品种配置"""
        total = ctypes.c_int(0)
        ptr = self._call(VI_SYMBOLS_GET_ALL, ctypes.c_void_p,
                         ctypes.byref(total),
                         argtypes=(ctypes.POINTER(ctypes.c_int),))
        return self._read_array(ptr, ConSymbol, total.value, owned=False)  # 不释放 (静态缓存)

    def symbol_get(self, symbol: str) -> Optional[ConSymbol]:
        """按名称获取品种"""
        ptr = self._call(VI_SYMBOL_GET, ctypes.c_void_p,
                         symbol.encode(), argtypes=(ctypes.c_char_p,))
        if not ptr:
            return None
        return ctypes.cast(ptr, ctypes.POINTER(ConSymbol)).contents

    # ---- 组 ----

    def groups_request(self) -> List[ConGroup]:
        """获取全部组配置"""
        total = ctypes.c_int(0)
        ptr = self._call(VI_GROUPS_REQUEST, ctypes.c_void_p,
                         ctypes.byref(total),
                         argtypes=(ctypes.POINTER(ctypes.c_int)))
        return self._read_array(ptr, ConGroup, total.value)

    # ---- 在线用户 ----

    def online_request(self) -> List[OnlineRecord]:
        """获取在线用户记录"""
        total = ctypes.c_int(0)
        ptr = self._call(VI_ONLINE_REQUEST, ctypes.c_void_p,
                         ctypes.byref(total),
                         argtypes=(ctypes.POINTER(ctypes.c_int),))
        return self._read_array(ptr, OnlineRecord, total.value)

    # ---- 保证金 ----

    def margins_get(self) -> List[MarginLevel]:
        """获取全部保证金级别 (Pumping 模式)"""
        total = ctypes.c_int(0)
        ptr = self._call(VI_MARGINS_GET, ctypes.c_void_p,
                         ctypes.byref(total),
                         argtypes=(ctypes.POINTER(ctypes.c_int),))
        return self._read_array(ptr, MarginLevel, total.value)

    def margin_level_get(self, login: int) -> Optional[MarginLevel]:
        """获取账户保证金级别 (Pumping 模式)"""
        ptr = self._call(VI_MARGIN_LEVEL_GET, ctypes.c_void_p,
                         ctypes.c_int(login),
                         argtypes=(ctypes.c_int,))
        if not ptr:
            return None
        return ctypes.cast(ptr, ctypes.POINTER(MarginLevel)).contents

    # ---- Pumping ----

    def pumping_switch(self, callback_fn: ctypes.c_void_p, param: int = 0) -> int:
        """切换到 Pumping 模式 (标准回调)
        
        callback 签名: void CALLBACK cb(int code, void* param)
        """
        return self._call(VI_PUMPING_SWITCH, ctypes.c_int,
                          callback_fn, ctypes.c_void_p(param),
                          argtypes=(ctypes.c_void_p, ctypes.c_void_p))

    def pumping_switch_ex(self, callback_fn: ctypes.c_void_p, param: int = 0) -> int:
        """切换到扩展 Pumping 模式 (带数据的回调)
        
        callback 签名: void CALLBACK cb(int code, int type, void* data, void* param)
        """
        return self._call(VI_PUMPING_SWITCH_EX, ctypes.c_int,
                          callback_fn, ctypes.c_int(0), ctypes.c_void_p(param),
                          argtypes=(ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p))

    # ---- Dealer ----

    def dealer_switch(self, callback_fn: ctypes.c_void_p, param: int = 0) -> int:
        """切换到 Dealing 模式"""
        return self._call(VI_DEALER_SWITCH, ctypes.c_int,
                          callback_fn, ctypes.c_void_p(param),
                          argtypes=(ctypes.c_void_p, ctypes.c_void_p))

    def dealer_request_get(self) -> Optional[RequestInfo]:
        """获取当前待处理请求"""
        ptr = self._call(VI_DEALER_REQUEST_GET, ctypes.c_void_p)
        if not ptr:
            return None
        return ctypes.cast(ptr, ctypes.POINTER(RequestInfo)).contents

    def dealer_send(self, info: RequestInfo, requote: bool = False) -> int:
        """确认或重报请求"""
        return self._call(VI_DEALER_SEND, ctypes.c_int,
                          ctypes.byref(info), ctypes.c_bool(requote),
                          argtypes=(ctypes.c_void_p, ctypes.c_bool))

    def dealer_reject(self, req_id: int) -> int:
        """拒绝请求"""
        return self._call(VI_DEALER_REJECT, ctypes.c_int,
                          ctypes.c_int(req_id), argtypes=(ctypes.c_int,))

    def dealer_reset(self, req_id: int) -> int:
        """退回队列"""
        return self._call(VI_DEALER_RESET, ctypes.c_int,
                          ctypes.c_int(req_id), argtypes=(ctypes.c_int,))

    # ---- K 线历史数据 ----

    def chart_request(self, symbol: str, period: int, start: int = 0, bars: int = 1000) -> List[RateInfo]:
        """获取历史 K 线数据

        Args:
            symbol: 品种名称，如 "EURUSD"
            period: 时间周期（分钟），如 1=M1, 60=H1, 1440=D1
            start:  起始时间 (unix timestamp, 0=最旧可用数据)
            bars:   最多返回 bar 数 (建议 ≤ 5000)

        Returns:
            RateInfo 列表（按时间升序）
        """
        info = ChartInfo()
        sym_bytes = symbol.encode('ascii', errors='replace')[:11]
        ctypes.memmove(info.symbol, sym_bytes, len(sym_bytes))
        info.period = period
        info.start  = start
        info.bars   = bars

        total = ctypes.c_int(0)
        ptr = self._call(
            VI_CHART_REQUEST, ctypes.c_void_p,
            ctypes.byref(info), ctypes.byref(total),
            argtypes=(ctypes.c_void_p, ctypes.POINTER(ctypes.c_int)),
        )
        return self._read_array(ptr, RateInfo, total.value)

    # ---- 辅助 ----

    def _read_array(self, ptr, ctype, count: int, owned: bool = True) -> list:
        """从指针读取 count 个 ctype 元素, 根据 owned 决定是否调用 MemFree"""
        if not ptr or count <= 0:
            return []
        try:
            arr_type = ctype * count
            arr = ctypes.cast(ptr, ctypes.POINTER(arr_type)).contents
            result = list(arr)
            return result
        finally:
            if owned and ptr:
                self.mem_free(ptr)

    def __repr__(self):
        return (
            f"MT4ManagerConnection(ptr={hex(self._ptr or 0)}, "
            f"connected={self._connected}, logged_in={self._logged_in})"
        )
