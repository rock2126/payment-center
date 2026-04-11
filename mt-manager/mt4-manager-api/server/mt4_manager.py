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


# ==================== vtable 索引常量 (MT4ManagerAPI.h build 1090) ====================
# 基于本项目 api/MT4ManagerAPI.h (ManAPIProgramBuild 1090, Version 400)
# 索引 = 类中虚函数声明的顺序(从0开始), 跨 build 版本 vtable 布局会变化。
# 如果使用 build 1270 或更新版本的 DLL, 需要重新对照对应版本的头文件校准所有索引。

# --- 基础方法 ---
VI_QUERY_INTERFACE         = 0
VI_ADDREF                  = 1
VI_RELEASE                 = 2
VI_MEM_FREE                = 3
VI_ERROR_DESCRIPTION       = 4
VI_WORKING_DIRECTORY       = 5

# --- 连接 ---
VI_CONNECT                 = 6
VI_DISCONNECT              = 7
VI_IS_CONNECTED            = 8
VI_LOGIN                   = 9
VI_LOGIN_SECURED           = 10
VI_KEYS_SEND               = 11
VI_PING                    = 12
VI_PASSWORD_CHANGE         = 13
VI_MANAGER_RIGHTS          = 14

# --- 服务器管理 ---
VI_SRV_RESTART             = 15
VI_SRV_CHARTS_SYNC         = 16
VI_SRV_LIVEUPDATE_START    = 17
VI_SRV_FEEDS_RESTART       = 18

# --- 配置 (CfgRequest*) ---
VI_CFG_REQUEST_COMMON      = 19
VI_CFG_REQUEST_TIME        = 20
VI_CFG_REQUEST_BACKUP      = 21
VI_CFG_REQUEST_SYMBOLGROUP = 22
VI_CFG_REQUEST_ACCESS      = 23
VI_CFG_REQUEST_DATASERVER  = 24
VI_CFG_REQUEST_HOLIDAY     = 25
VI_CFG_REQUEST_SYMBOL      = 26
VI_CFG_REQUEST_GROUP       = 27
VI_CFG_REQUEST_MANAGER     = 28
VI_CFG_REQUEST_FEEDER      = 29
VI_CFG_REQUEST_LIVEUPDATE  = 30
VI_CFG_REQUEST_SYNC        = 31
VI_CFG_REQUEST_PLUGINS     = 32

VI_CFG_UPDATE_COMMON       = 33
VI_CFG_UPDATE_ACCESS       = 34
VI_CFG_UPDATE_DATASERVER   = 35
VI_CFG_UPDATE_TIME         = 36
VI_CFG_UPDATE_HOLIDAY      = 37
VI_CFG_UPDATE_SYMBOL       = 38
VI_CFG_UPDATE_SYMBOLGROUP  = 39
VI_CFG_UPDATE_GROUP        = 40
VI_CFG_UPDATE_MANAGER      = 41
VI_CFG_UPDATE_FEEDER       = 42
VI_CFG_UPDATE_BACKUP       = 43
VI_CFG_UPDATE_LIVEUPDATE   = 44
VI_CFG_UPDATE_SYNC         = 45
VI_CFG_UPDATE_PLUGINS      = 46

VI_CFG_DELETE_ACCESS       = 47
VI_CFG_DELETE_DATASERVER   = 48
VI_CFG_DELETE_HOLIDAY      = 49
VI_CFG_DELETE_SYMBOL       = 50
VI_CFG_DELETE_GROUP        = 51
VI_CFG_DELETE_MANAGER      = 52
VI_CFG_DELETE_FEEDER       = 53
VI_CFG_DELETE_LIVEUPDATE   = 54
VI_CFG_DELETE_SYNC         = 55

VI_CFG_SHIFT_ACCESS        = 56
VI_CFG_SHIFT_DATASERVER    = 57
VI_CFG_SHIFT_HOLIDAY       = 58
VI_CFG_SHIFT_SYMBOL        = 59
VI_CFG_SHIFT_GROUP         = 60
VI_CFG_SHIFT_MANAGER       = 61
VI_CFG_SHIFT_FEEDER        = 62
VI_CFG_SHIFT_LIVEUPDATE    = 63
VI_CFG_SHIFT_SYNC          = 64
VI_CFG_SHIFT_PLUGINS       = 65

# --- 服务器 Feed & 性能 ---
VI_SRV_FEEDERS             = 66
VI_SRV_FEEDER_LOG          = 67

# --- Chart (历史K线 旧版) ---
VI_CHART_REQUEST_OBSOLETE  = 68
VI_CHART_ADD_OBSOLETE      = 69
VI_CHART_UPDATE_OBSOLETE   = 70
VI_CHART_DELETE_OBSOLETE   = 71

# --- 性能 & Backup ---
VI_PERFORMANCE_REQUEST     = 72
VI_BACKUP_INFO_USERS       = 73
VI_BACKUP_INFO_ORDERS      = 74
VI_BACKUP_REQUEST_USERS    = 75
VI_BACKUP_REQUEST_ORDERS   = 76
VI_BACKUP_RESTORE_USERS    = 77
VI_BACKUP_RESTORE_ORDERS   = 78

# --- Admin 用户/订单 ---
VI_ADM_USERS_REQUEST       = 79
VI_ADM_TRADES_REQUEST      = 80
VI_ADM_BALANCE_CHECK       = 81   # AdmBalanceCheckObsolete (返回 int)
VI_ADM_BALANCE_FIX         = 82
VI_ADM_TRADES_DELETE       = 83
VI_ADM_TRADE_RECORD_MODIFY = 84

# --- Symbol ---
VI_SYMBOLS_REFRESH         = 85
VI_SYMBOLS_GET_ALL         = 86
VI_SYMBOL_GET              = 87   # By name (填充 ConSymbol)
VI_SYMBOL_INFO_GET         = 88   # 填充 SymbolInfo
VI_SYMBOL_ADD              = 89
VI_SYMBOL_HIDE             = 90
VI_SYMBOL_CHANGE_OBSOLETE  = 91
VI_SYMBOL_SEND_TICK        = 92

# --- 组 & 邮件 ---
VI_GROUPS_REQUEST          = 93
VI_MAIL_SEND               = 94
VI_NEWS_SEND               = 95
VI_JOURNAL_REQUEST         = 96

# --- 用户 (直接请求, 非 Pumping) ---
VI_USERS_REQUEST           = 97
VI_USER_RECORDS_REQUEST    = 98
VI_USER_RECORD_NEW         = 99
VI_USER_RECORD_UPDATE      = 100
VI_USERS_GROUP_OP          = 101
VI_USER_PASSWORD_CHECK     = 102
VI_USER_PASSWORD_SET       = 103
VI_ONLINE_REQUEST          = 104

# --- 交易 ---
VI_TRADE_TRANSACTION       = 105
VI_TRADES_REQUEST          = 106
VI_TRADE_RECORDS_REQUEST   = 107
VI_TRADES_USER_HISTORY     = 108
VI_TRADE_CHECK_STOPS       = 109

# --- 报表 ---
VI_REPORTS_REQUEST         = 110
VI_DAILY_REPORTS_REQUEST   = 111

# --- 外部命令 & 插件 ---
VI_EXTERNAL_COMMAND        = 112
VI_PLUGIN_UPDATE           = 113

# --- Pumping ---
VI_PUMPING_SWITCH          = 114

# --- Pumping 缓存读取 (仅 Pumping 模式有效) ---
VI_GROUPS_GET              = 115
VI_GROUP_RECORD_GET        = 116
VI_SYMBOL_INFO_UPDATED     = 117
VI_USERS_GET               = 118
VI_USER_RECORD_GET         = 119
VI_ONLINE_GET              = 120
VI_ONLINE_RECORD_GET       = 121
VI_TRADES_GET              = 122
VI_TRADES_GET_BY_SYMBOL    = 123
VI_TRADES_GET_BY_LOGIN     = 124
VI_TRADES_GET_BY_MARKET    = 125
VI_TRADE_RECORD_GET        = 126
VI_TRADE_CLEAR_ROLLBACK    = 127
VI_MARGINS_GET             = 128
VI_MARGIN_LEVEL_GET        = 129
VI_REQUESTS_GET            = 130
VI_REQUEST_INFO_GET        = 131
VI_PLUGINS_GET             = 132
VI_PLUGIN_PARAM_GET        = 133
VI_MAIL_LAST               = 134
VI_NEWS_GET                = 135
VI_NEWS_TOTAL              = 136
VI_NEWS_TOPIC_GET          = 137
VI_NEWS_BODY_REQUEST       = 138
VI_NEWS_BODY_GET           = 139

# --- Dealer ---
VI_DEALER_SWITCH           = 140
VI_DEALER_REQUEST_GET      = 141
VI_DEALER_SEND             = 142
VI_DEALER_REJECT           = 143
VI_DEALER_RESET            = 144

# --- 杂项 ---
VI_TICK_INFO_LAST          = 145
VI_SYMBOLS_GROUP_GET       = 146
VI_SERVER_TIME             = 147
VI_MAILS_REQUEST           = 148

# --- 风控汇总 ---
VI_SUMMARY_GET_ALL         = 149
VI_SUMMARY_GET             = 150
VI_SUMMARY_GET_BY_COUNT    = 151
VI_SUMMARY_GET_BY_TYPE     = 152
VI_SUMMARY_CURRENCY        = 153
VI_EXPOSURE_GET            = 154
VI_EXPOSURE_VALUE_GET      = 155

# --- 保证金直接请求 (不需要 Pumping) ---
VI_MARGIN_LEVEL_REQUEST    = 156
VI_HISTORY_CORRECT         = 157

# --- Chart (新版, RateInfo 含 int open/high/low/close) ---
VI_CHART_REQUEST           = 158
VI_CHART_ADD               = 159
VI_CHART_UPDATE            = 160
VI_CHART_DELETE            = 161
VI_TICKS_REQUEST           = 162

# --- 扩展 Pumping ---
VI_PUMPING_SWITCH_EX       = 163

# --- Sync ---
VI_USERS_SYNC_START        = 164
VI_USERS_SYNC_READ         = 165
VI_USERS_SNAPSHOT          = 166
VI_TRADES_SYNC_START       = 167
VI_TRADES_SYNC_READ        = 168
VI_TRADES_SNAPSHOT         = 169
VI_DAILY_SYNC_START        = 170
VI_DAILY_SYNC_READ         = 171

# --- 利润重算 & Symbol 命令 ---
VI_TRADE_CALC_PROFIT       = 172
VI_SYMBOL_CHANGE           = 173

# --- 网络统计 & 日志 ---
VI_BYTES_SENT              = 174
VI_BYTES_RECEIVED          = 175
VI_MANAGER_COMMON          = 176
VI_LOGS_OUT                = 177
VI_LOGS_MODE               = 178

# --- 授权 ---
VI_LICENSE_CHECK           = 179

# --- Gateway 配置 ---
VI_CFG_REQUEST_GW_ACCOUNT  = 180
VI_CFG_REQUEST_GW_MARKUP   = 181
VI_CFG_REQUEST_GW_RULE     = 182
VI_CFG_UPDATE_GW_ACCOUNT   = 183
VI_CFG_UPDATE_GW_MARKUP    = 184
VI_CFG_UPDATE_GW_RULE      = 185
VI_CFG_DELETE_GW_ACCOUNT   = 186
VI_CFG_DELETE_GW_MARKUP    = 187
VI_CFG_DELETE_GW_RULE      = 188
VI_CFG_SHIFT_GW_ACCOUNT    = 189
VI_CFG_SHIFT_GW_MARKUP     = 190
VI_CFG_SHIFT_GW_RULE       = 191

# --- 新版余额校验 (返回 BalanceDiff*) ---
VI_ADM_BALANCE_CHECK_NEW   = 192

# --- 推送通知 ---
VI_NOTIFICATIONS_SEND      = 193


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
        """按名称获取品种配置 (SymbolsRefresh 后才有效)
        C++ 签名: SymbolGet(LPCSTR symbol, ConSymbol *cs) -> int
        """
        cs = ConSymbol()
        ret = self._call(VI_SYMBOL_GET, ctypes.c_int,
                         symbol.encode(), ctypes.byref(cs),
                         argtypes=(ctypes.c_char_p, ctypes.c_void_p))
        if ret != RET_OK:
            return None
        return cs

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

    def margin_level_get(self, login: int, group: str = "") -> Optional[MarginLevel]:
        """获取账户保证金级别 (Pumping 模式)
        C++ 签名: MarginLevelGet(const int login, LPCSTR group, MarginLevel *margin) -> int
        """
        margin = MarginLevel()
        ret = self._call(VI_MARGIN_LEVEL_GET, ctypes.c_int,
                         ctypes.c_int(login), group.encode(),
                         ctypes.byref(margin),
                         argtypes=(ctypes.c_int, ctypes.c_char_p, ctypes.c_void_p))
        if ret != RET_OK:
            return None
        return margin

    # ---- Pumping ----

    def pumping_switch(self, callback_fn: ctypes.c_void_p) -> int:
        """切换到 Pumping 模式 (标准回调)
        C++ 签名: PumpingSwitch(MTAPI_NOTIFY_FUNC pfnFunc, HWND destwnd, UINT eventmsg, int flags)
        非 GUI 环境下 destwnd=0, eventmsg=0, flags=0
        callback 签名: void __stdcall cb(int code)
        """
        return self._call(VI_PUMPING_SWITCH, ctypes.c_int,
                          callback_fn,
                          ctypes.c_void_p(0),    # HWND = NULL
                          ctypes.c_uint(0),      # eventmsg = 0
                          ctypes.c_int(0),       # flags = 0
                          argtypes=(ctypes.c_void_p, ctypes.c_void_p,
                                    ctypes.c_uint, ctypes.c_int))

    def pumping_switch_ex(self, callback_fn: ctypes.c_void_p, param: int = 0) -> int:
        """切换到扩展 Pumping 模式 (带数据的回调)
        
        callback 签名: void CALLBACK cb(int code, int type, void* data, void* param)
        """
        return self._call(VI_PUMPING_SWITCH_EX, ctypes.c_int,
                          callback_fn, ctypes.c_int(0), ctypes.c_void_p(param),
                          argtypes=(ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p))

    # ---- Dealer ----

    def dealer_switch(self, callback_fn: ctypes.c_void_p) -> int:
        """切换到 Dealing 模式
        C++ 签名: DealerSwitch(MTAPI_NOTIFY_FUNC pfnFunc, HWND destwnd, UINT eventmsg)
        非 GUI 环境下 destwnd=0, eventmsg=0
        """
        return self._call(VI_DEALER_SWITCH, ctypes.c_int,
                          callback_fn,
                          ctypes.c_void_p(0),    # HWND = NULL
                          ctypes.c_uint(0),      # eventmsg = 0
                          argtypes=(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint))

    def dealer_request_get(self) -> Optional[RequestInfo]:
        """获取当前待处理请求"""
        ptr = self._call(VI_DEALER_REQUEST_GET, ctypes.c_void_p)
        if not ptr:
            return None
        return ctypes.cast(ptr, ctypes.POINTER(RequestInfo)).contents

    def dealer_send(self, info: RequestInfo, requote: int = 0, mode: int = 0) -> int:
        """确认或重报请求
        C++ 签名: DealerSend(const RequestInfo *info, const int requote, const int mode)
        requote=0 表示确认成交价, requote=1 表示重报 (Requote)
        """
        return self._call(VI_DEALER_SEND, ctypes.c_int,
                          ctypes.byref(info), ctypes.c_int(requote), ctypes.c_int(mode),
                          argtypes=(ctypes.c_void_p, ctypes.c_int, ctypes.c_int))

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

        # C++ 签名: ChartRequest(const ChartInfo *chart, __time32_t *timesign, int *total)
        # timesign=0 表示获取所有数据; 传入上次同步的时间戳可做增量更新
        timesign = ctypes.c_uint(0)   # __time32_t (32-bit unsigned)
        total    = ctypes.c_int(0)
        ptr = self._call(
            VI_CHART_REQUEST, ctypes.c_void_p,
            ctypes.byref(info), ctypes.byref(timesign), ctypes.byref(total),
            argtypes=(ctypes.c_void_p,
                      ctypes.POINTER(ctypes.c_uint),
                      ctypes.POINTER(ctypes.c_int)),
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
