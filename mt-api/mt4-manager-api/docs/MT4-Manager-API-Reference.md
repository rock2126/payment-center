# MT4 Manager API — 完整参考文档

> 来源：[MetaQuotes 支持 — MT4 Manager API](https://support.metaquotes.net/en/docs/mt4/api/manager_api)  
> 最后更新：2026-04-08

---

## 目录

1. [开发注意事项](#开发注意事项)
2. [DLL 库](#dll-库)
3. [架构 — CManagerInterface 状态](#架构--cmanagerinterface-状态)
4. [应用生命周期](#应用生命周期)
5. [导出函数与工厂](#导出函数与工厂)
6. [通用函数](#通用函数)
7. [连接服务器](#连接服务器)
8. [配置数据库](#配置数据库)
9. [服务器管理](#服务器管理)
10. [价格数据](#价格数据)
11. [数据源](#数据源)
12. [备份](#备份)
13. [交易](#交易)
14. [交易处理（Dealer 模式）](#交易处理dealer-模式)
15. [用户](#用户)
16. [在线连接](#在线连接)
17. [品种](#品种)
18. [邮件、新闻与通知](#邮件新闻与通知)
19. [报表](#报表)
20. [汇总持仓](#汇总持仓)
21. [敞口](#敞口)
22. [协议扩展](#协议扩展)
23. [Pumping 模式](#pumping-模式)
24. [扩展 Pumping（PumpingSwitchEx）](#扩展-pumpingpumpingswitchex)
25. [Pumping 代码参考](#pumping-代码参考)
26. [保证金与强平处理](#保证金与强平处理)
27. [盈亏计算](#盈亏计算)
28. [数据结构参考](#数据结构参考)
29. [返回码参考](#返回码参考)
30. [Python 封装 DLL 原理详解](#python-封装-dll-原理详解)

---

## 开发注意事项

以下注意事项适用于**所有** MT4 API 实现：

### 32 位 `time_t`
MT4 API 使用 **32 位 `time_t`**。新版 MSVC 默认使用 64 位。请务必在项目预处理器定义中添加：
```c
#define _USE_32BIT_TIME_T
```

### 手数/交易量规格
所有函数和结构体中，交易量（手数）均**乘以 100**：
- `100` = 1.00 手
- `1`   = 0.01 手

### 使用前重置结构体
使用前务必对结构体进行零初始化：
```c
UserRecord uinf = {0};
```

### 保留字段
许多结构体含有保留字段，**请勿使用**——MetaQuotes 可能随时删除或替换这些字段。

### 插件 / DataFeed DLL 的 DEF 文件
开发服务器 API 插件或 DataFeed DLL 时，需包含列出所有导出函数的 `.def` 文件：
```
LIBRARY AdvancedDealerHelper

EXPORTS
    MtSrvAbout
    MtSrvStartup
    MtSrvPluginCfgAdd
    MtSrvPluginCfgSet
    MtSrvPluginCfgGet
    MtSrvPluginCfgNext
    MtSrvPluginCfgDelete
    MtSrvPluginCfgTotal
    MtSrvTradeRequestApply
    MtSrvHistoryTickApply
```

---

## DLL 库

| 项目 | 说明 |
|------|---------|
| **32 位 DLL** | `mtmanapi.dll` —— **推荐**，功能完整 |
| **64 位 DLL** | `mtmanapi64.dll` —— "按现状提供"；**缺失**：`MailsRequest`、`MailSend`、`NewsSend`、`NewsGet`、`NewsTopicGet`、`NewsBodyGet` |
| **C/C++ 头文件** | `MT4ManagerAPI.h` —— 描述全部 API 的单一头文件 |
| **Delphi 头文件** | `ManagerAPI.pas` |
| **服务器上的位置** | `<MT4AdminInstallDir>\api\` |
| **分发方式** | 随 MT4 管理员终端打包，通过 LiveUpdate 更新。**不提供单独下载。** |
| **示例程序** | `ManagerAPIAdmin`、`ManagerAPISample`、`ManagerAPITrade`、`DelphiSample`、`DelphiPumping` |

---

## 架构 — CManagerInterface 状态

`CManagerInterface` 在任意时刻只能处于以下**三种互斥状态之一**：

| 状态 | 说明 |
|-------|-------------|
| **直连模式** | 默认状态。可执行管理命令、备份、直接数据库访问、品种操作、邮件/新闻（仅 32 位）。 |
| **Pumping 模式** | 服务器通过回调向客户端实时推送更新。此状态下无法发出直接数据库请求。 |
| **Dealing 模式** | 客户端交易请求处理。应用从服务器队列中拉取请求。 |

---

## 应用生命周期

```c
#include "MT4ManagerAPI.h"

// 1. 创建接口（工厂自动加载 32/64 位 DLL）
CManagerFactory factory;
factory.WinsockStartup();
CManagerInterface* manager = factory.Create(ManAPIVersion);

// 2. 设置工作目录（日志、缓存）
manager->WorkingDirectory("C:\\MyApp\\");

// 3. 连接（MT4 默认端口 = 443）
int res = manager->Connect("192.168.1.1:443");

// 4. 认证
res = manager->Login(123, "password");

// 5. 执行业务操作 ...

// 6. 释放 API 返回的数据指针
manager->MemFree(dataPtr);

// 7. 释放接口
manager->Release();
```

**重要规则：**
- 对 API 函数返回的所有指针，务必调用 `MemFree(ptr)` 释放内存。
- 使用 `ErrorDescription(code)` 获取人类可读的错误描述。
- 每隔约 30 秒调用 `Ping()` 维持连接。
- 当 `IsConnected()` 返回 false 时，重新连接并登录。
- 处于 Pumping 或 Dealing 模式的连接无法发出直接数据库请求——需使用独立的连接池连接。

---

## 导出函数与工厂

| 函数 / 类 | 用途 |
|-----------------|---------|
| `MtManVersion()` | 返回 API 库版本和编译号 |
| `MtManCreate(version)` | 创建并返回 `CManagerInterface*` 实例 |
| `CManagerFactory` | `MT4ManagerAPI.h` 中的 C++ 辅助类，自动加载正确的 DLL 并封装导出函数 |

---

## 通用函数

| 函数 | 用途 |
|----------|---------|
| `QueryInterface` | 返回 Manager API 对象接口指针 |
| `AddRef` | 递增接口引用计数 |
| `Release` | 删除 Manager 接口（完成后调用） |
| `MemFree(ptr)` | 释放 API 调用返回的内存块 |
| `ErrorDescription(code)` | 返回错误码的文字描述 |
| `WorkingDirectory(path)` | 设置日志/缓存的工作目录 |
| `PumpingSwitch(callback/hwnd)` | 切换到基本 Pumping 模式 |
| `PumpingSwitchEx(callback, param)` | 切换到扩展 Pumping 模式 |
| `BytesSent()` | 本会话网络发送总字节数 |
| `BytesReceived()` | 本会话网络接收总字节数 |
| `LogsOut(msg)` | 通过 Manager API 日志记录消息 |
| `LogsMode(mode)` | 选择日志操作模式 |
| `LicenseCheck(feature)` | 检查应用许可证是否包含某功能 |

---

## 连接服务器

| 函数 | 用途 |
|----------|---------|
| `Connect(server)` | 连接到交易服务器（`"host:port"`，默认端口 443） |
| `Disconnect()` | 断开与服务器的连接 |
| `IsConnected()` | 返回连接状态（bool） |
| `Login(login, password)` | 使用管理员账户进行认证 |
| `LoginSecured(...)` | RSA 密钥认证 —— **已废弃** |
| `KeysSend(...)` | 发送 RSA 公钥 —— **已废弃** |
| `Ping()` | 保活 / 测试连接 |
| `PasswordChange(password, isInvestor)` | 修改管理员密码 |
| `ManagerRights()` | 返回包含权限信息的 `ConManager` 结构体 |

---

## 配置数据库

提供对所有交易服务器设置的读写访问。大多数函数需要 `ConManager::admin` 权限。

### 防火墙配置

防火墙屏蔽来自不需要 IP 范围的连接。**最后匹配的规则生效**（始终允许的地址除外），规则位置决定优先级。

| 函数 | 用途 |
|----------|---------|
| `CfgRequestAccess(count*)` | 获取所有防火墙规则（`ConAccess[]`） |
| `CfgUpdateAccess(config)` | 添加或更新防火墙规则 |
| `CfgDeleteAccess(index)` | 按索引删除防火墙规则 |
| `CfgShiftAccess(from, to)` | 改变防火墙规则的位置 |

### 通用配置

系统级设置（许可证信息、组件更新模式）。

| 函数 | 用途 |
|----------|---------|
| `CfgRequestCommon(config*)` | 获取平台通用配置（`ConCommon`） |
| `CfgUpdateCommon(config)` | 设置平台通用配置 |
| `ManagerCommon(config*)` | 获取通用配置（备用方法） |

### 时间配置

| 函数 | 用途 |
|----------|---------|
| `CfgRequestTime(config*)` | 获取平台时间配置（`ConTime`） |
| `CfgUpdateTime(config)` | 设置平台时间配置 |

### 备份配置

| 函数 | 用途 |
|----------|---------|
| `CfgRequestBackup(config*)` | 获取备份配置（`ConBackup`） |
| `CfgUpdateBackup(config)` | 设置备份配置 |

### 数据源配置

| 函数 | 用途 |
|----------|---------|
| `CfgRequestFeeder(count*)` | 获取所有数据源配置（`ConFeeder[]`） |
| `CfgUpdateFeeder(config)` | 添加或更新数据源配置 |
| `CfgDeleteFeeder(index)` | 按索引删除数据源配置 |
| `CfgShiftFeeder(from, to)` | 改变数据源配置的位置 |

### 分组配置

| 函数 | 用途 |
|----------|---------|
| `CfgRequestGroup(count*)` | 获取所有分组配置（`ConGroup[]`） |
| `CfgUpdateGroup(config)` | 添加或更新分组配置 |
| `CfgDeleteGroup(index)` | 按索引删除分组配置 |
| `CfgShiftGroup(from, to)` | 移动分组配置的位置 |
| `GroupsRequest(count*)` | 直接从服务器获取分组配置 |
| `GroupsGet(count*)` | 在 Pumping 模式下获取分组配置 |
| `GroupRecordGet(name)` | 在 Pumping 模式下按名称获取单个分组配置 |

### 节假日配置

| 函数 | 用途 |
|----------|---------|
| `CfgRequestHoliday(count*)` | 获取所有节假日配置（`ConHoliday[]`） |
| `CfgUpdateHoliday(config)` | 添加或更新节假日 |
| `CfgDeleteHoliday(index)` | 按索引删除节假日 |
| `CfgShiftHoliday(from, to)` | 改变节假日的位置 |

### LiveUpdate 配置

> `CfgUpdateLiveUpdate`、`CfgDeleteLiveUpdate`、`CfgShiftLiveUpdate` 均**已废弃，不再使用**。

| 函数 | 用途 |
|----------|---------|
| `CfgRequestLiveUpdate(count*)` | 获取 LiveUpdate 配置（`ConLiveUpdate[]`） |

### 管理员配置

| 函数 | 用途 |
|----------|---------|
| `CfgRequestManager(count*)` | 获取所有管理员配置（`ConManager[]`） |
| `CfgUpdateManager(config)` | 添加或更新管理员账户 |
| `CfgDeleteManager(index)` | 按索引删除管理员账户 |
| `CfgShiftManager(from, to)` | 改变管理员在列表中的位置 |

### 品种配置

| 函数 | 用途 |
|----------|---------|
| `CfgRequestSymbol(count*)` | 获取所有品种配置（`ConSymbol[]`） |
| `CfgUpdateSymbol(config)` | 添加或更新品种 |
| `CfgDeleteSymbol(index)` | 按索引删除品种 |
| `CfgShiftSymbol(from, to)` | 改变品种的位置 |
| `CfgRequestSymbolGroup(count*)` | 获取所有品种分组描述（`ConSymbolGroup[]`） |
| `CfgUpdateSymbolGroup(index, config)` | 在指定位置创建或修改品种分组 |
| `SymbolsGroupsGet(count*)` | 在 Pumping 模式下获取品种分组 |

### 网关配置（STP）

| 函数 | 用途 |
|----------|---------|
| `CfgRequestGatewayAccount(count*)` | 获取 STP 网关账户（`ConGatewayAccount[]`） |
| `CfgUpdateGatewayAccount(config)` | 添加或更新网关账户 |
| `CfgDeleteGatewayAccount(index)` | 按索引删除网关账户 |
| `CfgShiftGatewayAccount(from, to)` | 改变网关账户的位置 |
| `CfgRequestGatewayMarkup(count*)` | 获取价格校正规则（`ConGatewayMarkup[]`） |
| `CfgUpdateGatewayMarkup(config)` | 添加或更新价格校正规则 |
| `CfgDeleteGatewayMarkup(index)` | 删除价格校正规则 |
| `CfgShiftGatewayMarkup(from, to)` | 改变价格校正规则的位置 |
| `CfgRequestGatewayRule(count*)` | 获取网关路由规则（`ConGatewayRule[]`） |
| `CfgUpdateGatewayRule(config)` | 添加或更新路由规则 |
| `CfgDeleteGatewayRule(index)` | 按索引删除路由规则 |
| `CfgShiftGatewayRule(from, to)` | 改变路由规则的位置 |

### 数据中心配置

数据中心是带图表缓存的 MT4 接入点，用于减轻主服务器负担并防御 DDoS。

| 函数 | 用途 |
|----------|---------|
| `CfgRequestDataServer(count*)` | 获取所有数据中心配置（`ConDataServer[]`） |
| `CfgUpdateDataServer(config)` | 添加或更新数据中心 |
| `CfgDeleteDataServer(index)` | 按索引删除数据中心 |
| `CfgShiftDataServer(from, to)` | 改变数据中心的位置 |

### 同步配置

同步通过与其他服务器对齐来解决历史价格数据缺失问题。

| 函数 | 用途 |
|----------|---------|
| `CfgRequestSync(count*)` | 获取同步配置（`ConSync[]`） |
| `CfgUpdateSync(config)` | 添加或更新同步配置 |
| `CfgDeleteSync(index)` | 按索引删除同步配置 |
| `CfgShiftSync(from, to)` | 改变同步配置的位置 |

### 插件配置

| 函数 | 用途 |
|----------|---------|
| `CfgRequestPlugin(count*)` | 获取插件配置及其参数 |
| `CfgUpdatePlugin(config)` | 更新插件配置和参数 |
| `CfgShiftPlugin(from, to)` | 改变插件在列表中的位置 |
| `PluginUpdate(plugin)` | 在 Pumping 模式下更新插件参数 |
| `PluginsGet(count*)` | 在 Pumping 模式下获取插件配置 |
| `PluginParamGet(index)` | 按索引获取插件参数 |

---

## 服务器管理

| 函数 | 用途 |
|----------|---------|
| `SrvRestart()` | 重启交易服务器 |
| `SrvChartsSync()` | 在服务器上启动历史同步 |
| `SrvLiveUpdateStart()` | 启动交易平台的 LiveUpdate |
| `PerformanceRequest(from, to, count*)` | 获取服务器性能监控数据（`PerformanceInfo[]`）——首次请求后须自行维护本地数据库，仅增量查询缺失数据 |
| `JournalRequest(request)` | 请求服务器日志条目 |
| `ServerTime()` | 获取服务器当前交易时间 |

---

## 价格数据

历史价格数据以一分钟 K 线和 Tick 两种形式提供。

| 函数 | 用途 |
|----------|---------|
| `ChartRequest(info, count*)` | 获取指定品种和时间周期的价格 K 线（`RateInfo[]`） |
| `ChartAdd(symbol, period, rates[], count)` | 为品种添加历史 K 线 |
| `ChartUpdate(symbol, period, rates[], count)` | 编辑现有历史 K 线 |
| `ChartDelete(symbol, period, from, to)` | 删除指定时间范围内的历史 K 线 |
| `TicksRequest(request, count*)` | 获取品种在指定时间段内的 Tick 数据（`TickAPI[]`） |
| `TickInfoLast(symbol, count*)` | 获取品种最新 Tick（`TickInfo[]`） |
| `HistoryCorrect(symbol)` | 从 M1 数据重建高周期 K 线 |

---

## 数据源

| 函数 | 用途 |
|----------|---------|
| `SrvFeeders(count*)` | 获取数据源信息（`ServerFeed[]`） |
| `SrvFeederLog(name)` | 按名称获取数据源日志 |
| `SrvFeedsRestart()` | 重启服务器上的所有数据源 |

---

## 备份

| 函数 | 用途 |
|----------|---------|
| `BackupInfoUsers(date, count*)` | 获取服务器上用户备份数据库的信息（`BackupInfo[]`） |
| `BackupInfoOrders(date, count*)` | 获取订单备份数据库的信息（`BackupInfo[]`） |
| `BackupRequestUsers(date, logins[], count)` | 从备份中请求用户记录（`UserRecord[]`） |
| `BackupRequestOrders(date, tickets[], count)` | 从备份中请求订单（`TradeRecord[]`） |
| `BackupRestoreUsers(users[], count)` | 恢复用户记录，返回 `TradeRestoreResult[]` |
| `BackupRestoreOrders(trades[], count)` | 恢复订单，返回 `TradeRestoreResult[]` |

> 调用 `BackupRestoreUsers/Orders` 后，需调用 `AdmBalanceFix(login)` 修正已恢复账户的余额。

---

## 交易

### 订单

#### 直连模式（非 Pumping）访问

| 函数 | 用途 |
|----------|---------|
| `AdmTradesRequest(groups)` | 按逗号分隔的分组名请求所有订单 |
| `AdmTradesDelete(tickets[], count)` | 按 ticket 数组删除订单 |
| `AdmTradeRecordModify(trade)` | 直接在服务器上修改交易记录 |
| `TradeTransaction(trans, prices, count)` | 执行交易或余额操作 |
| `TradesRequest(login)` | 获取客户端登录号的所有开放订单 |
| `TradeRecordsRequest(tickets[], count)` | 按 ticket 获取指定订单（开放或已关闭） |
| `TradesUserHistory(login, from, to, count*)` | 获取客户端在指定时间段内的交易历史 |

#### Pumping 模式访问

| 函数 | 用途 |
|----------|---------|
| `TradesGet(count*)` | 所有开放订单 |
| `TradeRecordGet(ticket)` | 按 ticket 获取单个订单 |
| `TradesGetBySymbol(symbol, count*)` | 指定品种的所有开放订单 |
| `TradesGetByLogin(login, group, count*)` | 指定客户端的所有开放订单 |
| `TradesGetByMarket(count*)` | 按距市价距离排序的所有开放订单 |
| `TradeClearRollback(ticket)` | 清除已触发订单的回滚激活标志 |

> `TradeTransaction` 执行成功后，新订单或余额操作的 ticket 号将写入 `TradeTransInfo::order` 字段。

#### `TradeTransaction` 示例

```c
// 开仓 BUY：
TradeTransInfo trans = {0};
trans.type    = TT_BR_ORDER_OPEN;
trans.cmd     = OP_BUY;
trans.orderby = clientLogin;
COPY_STR(trans.symbol, "EURUSD");
trans.volume  = 100;       // 1.00 手
trans.price   = currentAsk;
manager->TradeTransaction(&trans, NULL, 0);

// 余额充值 / 存款：
memset(&trans, 0, sizeof(trans));
trans.type    = TT_BR_BALANCE;
trans.cmd     = OP_BALANCE;
trans.orderby = clientLogin;
trans.price   = 100.00;    // 以账户货币计的金额
COPY_STR(trans.comment, "Deposit");
manager->TradeTransaction(&trans, NULL, 0);
```

### 交易请求

交易商队列中的挂起请求：

| 函数 | 用途 |
|----------|---------|
| `RequestsGet(count*)` | 获取队列中所有挂起请求（`RequestInfo[]`） |
| `RequestInfoGet(index)` | 按队列索引获取指定请求 |

### 保证金状态

| 函数 | 用途 |
|----------|---------|
| `MarginsGet(count*)` | 获取所有持仓客户端的保证金需求（`MarginLevel[]`） |
| `MarginLevelGet(login, level*)` | 在 Pumping 模式下按登录号获取客户端保证金状态 |
| `MarginLevelRequest(login, level*)` | 直接从服务器获取保证金状态（绕过 Pumping 缓存） |

> **重要：** `MarginLevelGet` 对**无持仓**账户返回 `RET_ERROR`——这是正常现象，遍历所有账户时忽略此错误即可。

### 系统工具

| 函数 | 用途 |
|----------|---------|
| `TradeCheckStops(trade)` | 检查交易的止损/止盈水平 |
| `TradeCalcProfit(trade)` | 计算交易盈亏（填充 `trade.profit`） |
| `TradesSnapshot(count*)` | 获取该管理员可访问的所有订单 ticket 列表 |
| `TradesSyncStart` | 仅供内部使用，请勿调用 |
| `TradesSyncRead` | 仅供内部使用，请勿调用 |

---

## 交易处理（Dealer 模式）

Dealing 模式允许应用作为自动交易商处理客户端交易请求。

| 函数 | 用途 |
|----------|---------|
| `DealerSwitch(callback)` | 切换到 Dealing 模式，回调接收 `DEAL_*` 代码 |
| `DealerRequestGet(request*)` | 从服务器队列中拉取下一个 `RequestInfo` |
| `DealerSend(prices, requote)` | 确认或重新报价请求 |
| `DealerReject(ticket)` | 拒绝请求 |
| `DealerReset(ticket)` | 将请求退回队列给其他交易商处理 |

### Dealing 回调代码

| 代码 | 含义 |
|------|---------|
| `DEAL_START_DEALING` | 已成功切换到 Dealing 模式 |
| `DEAL_REQUEST_NEW` | 收到新的客户端请求 |
| `DEAL_STOP_DEALING` | Dealing 模式已停止 |

### Dealing 流程示例

```c
void __stdcall DealerCallback(int code, void* param) {
    CManagerInterface* mgr = (CManagerInterface*)param;
    if (code != DEAL_REQUEST_NEW) return;

    RequestInfo req = {0};
    if (mgr->DealerRequestGet(&req) != RET_OK) return;

    // 方案 1：按当前市价接受
    mgr->DealerSend(prices, FALSE);

    // 方案 2：重新报价——先设置 req.prices
    // prices[0] = req.prices[0] = newBid; prices[1] = newAsk;
    // mgr->DealerSend(prices, TRUE);

    // 方案 3：拒绝
    // mgr->DealerReject(req.id);

    // 方案 4：退回队列
    // mgr->DealerReset(req.id);
}
manager->DealerSwitch(DealerCallback, manager);
```

---

## 用户

### 管理员函数

| 函数 | 用途 |
|----------|---------|
| `AdmUsersRequest(groups)` | 按逗号分隔的分组名获取客户端记录 |
| `AdmBalanceCheck(login)` | 检查客户端余额与交易历史是否一致（`BalanceDiff[]`） |
| `AdmBalanceFix(login)` | 修正 `AdmBalanceCheck` 发现的余额差异 |

### 直连访问

| 函数 | 用途 |
|----------|---------|
| `UsersRequest(count*)` | 获取所有客户端记录（`UserRecord[]`） |
| `UserRecordsRequest(logins[], count)` | 按登录号列表获取指定客户端记录 |
| `UserRecordNew(user)` | 创建新客户端账户 |
| `UserRecordUpdate(user)` | 更新现有客户端账户 |
| `UsersGroupOp(logins[], count, group, leverage)` | 批量修改分组和/或杠杆 |
| `UserPasswordCheck(login, password)` | 验证账户主密码 |
| `UserPasswordSet(login, password, changeInvestor)` | 修改客户端密码；若使用扩展认证，同时可重置服务器端公钥——服务器将在下次连接时向客户端请求新密钥 |
| `UsersSnapshot(logins*, count*)` | 获取该管理员可访问的所有登录号列表 |

### Pumping 模式访问

| 函数 | 用途 |
|----------|---------|
| `UsersGet(count*)` | 所有客户端记录 |
| `UserRecordGet(login)` | 按登录号获取单个客户端记录 |
| `UsersSyncStart` | 仅供内部使用，请勿调用 |
| `UsersSyncRead` | 仅供内部使用，请勿调用 |

---

## 在线连接

| 函数 | 用途 |
|----------|---------|
| `OnlineRequest(count*)` | 获取当前在线客户端列表（`OnlineRecord[]`） |
| `OnlineGet(count*)` | 在 Pumping 模式下获取在线客户端列表 |
| `OnlineRecordGet(login)` | 在 Pumping 模式下获取指定登录号的 `OnlineRecord` |

---

## 品种

控制"市场观察"品种列表。应用**只接收已添加到市场观察的品种的 Tick 数据**。

| 函数 | 用途 |
|----------|---------|
| `SymbolsRefresh()` | 从交易服务器下载完整品种列表（首次调用全量下载并存为 `symbols.raw`；后续调用仅在设置变更时更新） |
| `SymbolsGetAll(count*)` | 获取所有品种的完整配置（`ConSymbol[]`） |
| `SymbolGet(name)` | 按名称获取品种的 `ConSymbol` |
| `SymbolInfoGet(name)` | 获取市场观察品种的简要 `SymbolInfo` |
| `SymbolInfoUpdated(count*)` | 获取所有市场观察品种的 `SymbolInfo` |
| `SymbolAdd(name)` | 将品种添加到市场观察（开始接收 Tick） |
| `SymbolHide(name)` | 从市场观察移除品种（停止 Tick） |
| `SymbolSendTick(tick)` | 向品种价格流注入报价 |
| `SymbolChange(symbol, mask)` | 编辑品种设置：点差、执行模式、止损水平、背景颜色（需要"市场观察"权限） |
| `SymbolsGroupsGet(count*)` | 在 Pumping 模式下获取品种分组描述 |

---

## 邮件、新闻与通知

> **64 位 DLL 限制：** `MailsRequest`、`MailSend`、`NewsSend`、`NewsGet`、`NewsTopicGet`、`NewsBodyGet` 在 `mtmanapi64.dll` 中**缺失**。如需完整邮件/新闻支持，请使用 32 位 DLL。

| 函数 | 用途 |
|----------|---------|
| `MailSend(mail)` | 通过内部邮件系统发送邮件 |
| `MailsRequest(login, count*)` | 从内部邮件系统获取邮件（`MailBoxHeader[]`） |
| `MailLast(header*)` | 获取最后一封收到的邮件信息 |
| `NewsSend(topic)` | 向新闻流发布新闻简报 |
| `NewsGet(count*)` | 获取所有新闻条目的键 |
| `NewsTotal()` | 获取管理员接口接收到的新闻总数 |
| `NewsTopicGet(index)` | 按索引获取 `NewsTopic` 头部信息 |
| `NewsBodyRequest(key)` | 按键从服务器请求新闻正文 |
| `NewsBodyGet(key)` | 在 Pumping 模式下按键获取新闻正文 |
| `NotificationsSend(ids[], logins[], msg)` | 通过 MetaQuotes ID 发送推送通知 |

---

## 报表

日报存储每日收市和每月末账户状态快照。

| 函数 | 用途 |
|----------|---------|
| `ReportsRequest(req, count*)` | 获取已平仓持仓用于自定义报表生成（`TradeRecord[]`） |
| `DailyReportsRequest(req, count*)` | 获取指定时间段和客户端列表的日报（`DailyReport[]`） |
| `DailySyncStart` | 仅供内部使用，请勿调用 |
| `DailySyncRead` | 仅供内部使用，请勿调用 |

**正确设置日报时间边界（UTC）：**
```c
ReportGroupRequest req = {0};
COPY_STR(req.group, "demo");
req.from = (time(NULL) / 86400) * 86400;   // 今日 00:00:00 UTC
req.to   = req.from + 86400;               // 今日 24:00:00 UTC
int count = 0;
DailyReport* reps = manager->DailyReportsRequest(&req, &count);
// 使用报表...
manager->MemFree(reps);
```

---

## 汇总持仓

汇总持仓表示按品种聚合的客户端净持仓和经纪商对冲持仓。

| 函数 | 用途 |
|----------|---------|
| `SummaryGetAll(count*)` | 获取所有品种的汇总持仓（`SymbolSummary[]`） |
| `SummaryGet(symbol)` | 获取指定品种的汇总持仓 |
| `SummaryGetByCount(index)` | 按数组索引获取汇总持仓 |
| `SummaryGetByType(type, count*)` | 获取指定类型品种的汇总持仓 |
| `SummaryCurrency(symbol, currency)` | 为汇总持仓设置品种计算货币 |

---

## 敞口

客户端敞口和经纪商对冲资产：

| 函数 | 用途 |
|----------|---------|
| `ExposureGet(count*)` | 获取所有客户端资产和公司对冲资产（`ExposureValue[]`） |
| `ExposureValueGet(names[], count)` | 获取指定资产名称的敞口 |

---

## 协议扩展

| 函数 | 用途 |
|----------|---------|
| `ExternalCommand(cmd, data, size)` | 向服务器端插件发送自定义命令 |

用于通过实现 `MtSrvExternalCommand` 的自定义服务器插件扩展 Manager↔Server 协议。

---

## Pumping 模式

### 基本 Pumping（回调方式）

```c
void WINAPI PumpCallback(int code, int type, void* data, void* param) {
    switch (code) {
        case PUMP_START_PUMPING:
            // 加载完整初始状态
            int n = 0;
            UserRecord* users = manager->UsersGet(&n);
            // ... 处理并存储
            manager->MemFree(users);
            break;

        case PUMP_UPDATE_USERS: {
            // 在基本 Pumping 模式下，重新拉取变更的数据
            int n = 0;
            UserRecord* users = manager->UsersGet(&n);
            manager->MemFree(users);
            break;
        }

        case PUMP_UPDATE_TRADES: {
            int n = 0;
            TradeRecord* trades = manager->TradesGet(&n);
            manager->MemFree(trades);
            break;
        }

        case PUMP_STOP_PUMPING:
            // 在此实现重连逻辑
            break;
    }
}

manager->PumpingSwitch(PumpCallback);
```

---

## 扩展 Pumping（PumpingSwitchEx）

提供带事务类型信息（添加/删除/更新）的细粒度类型化回调。

```c
void __stdcall NotifyCallBack(int code, int type, void* data, void* param) {
    // code  — 发生变更的内容（PUMP_UPDATE_* 常量）
    // type  — TRANS_ADD | TRANS_DELETE | TRANS_UPDATE | TRANS_CHANGE_GRP
    // data  — 类型化指针（根据 code 进行类型转换）
    // param — 传递给 PumpingSwitchEx 的用户参数
}

if (manager->PumpingSwitchEx(PumpingNotify, 0, NULL) != RET_OK)
    printf("pumping switch error");
```

### 扩展 Pumping 完整示例（PUMP_UPDATE_TRADES）

```c
void __stdcall PumpingNotify(int code, int type, void* data, void* param)
{
    if (code == PUMP_UPDATE_TRADES && data != NULL)
    {
        TradeRecord* trade = (TradeRecord*)data;
        switch (type)
        {
            case TRANS_ADD:
                printf("#%d added", trade->order);
                break;
            case TRANS_DELETE:
                printf("#%d closed", trade->order);
                break;
            case TRANS_UPDATE:
                if (trade->login == 0) printf("#%d deleted", trade->order);
                else                  printf("#%d updated", trade->order);
                break;
        }
    }
}
```

### 事务类型

| 常量 | 含义 |
|----------|---------|
| `TRANS_ADD` | 对象已添加 |
| `TRANS_DELETE` | 对象已删除 |
| `TRANS_UPDATE` | 对象已修改 |
| `TRANS_CHANGE_GRP` | 对象已更换分组 |

### 按 code 转换数据指针

| `code` | `data` 转换为 |
|--------|--------------|
| `PUMP_UPDATE_USERS` | `UserRecord*` |
| `PUMP_UPDATE_ONLINE` | `int*`（登录号） |
| `PUMP_UPDATE_TRADES` | `TradeRecord*` |
| `PUMP_UPDATE_NEWS` | `NewsTopic*` 或 `NewsTopicNew*` |
| `PUMP_UPDATE_MAIL` | `MailBox*` |
| `PUMP_UPDATE_SYMBOLS` | `ConSymbol*` |
| `PUMP_UPDATE_GROUPS` | `ConGroup*` |
| `PUMP_UPDATE_REQUESTS` | `RequestInfo*` |

---

## Pumping 代码参考

| 代码 | 事件 | 建议操作 |
|------|--------------|-------------------|
| `PUMP_START_PUMPING` | 已进入 Pumping 模式 | 为所有类别加载完整初始状态 |
| `PUMP_UPDATE_SYMBOLS` | 品种配置已变更 | `SymbolsGetAll()` / `SymbolGet()` / `SymbolInfoGet()` |
| `PUMP_UPDATE_GROUPS` | 分组配置已变更 | `GroupsGet()` / `GroupRecordGet()` |
| `PUMP_UPDATE_USERS` | 客户端记录已变更 | `UsersGet()` / `UserRecordGet()` |
| `PUMP_UPDATE_ONLINE` | 客户端连接/断开 | `OnlineGet()` / `OnlineRecordGet()` |
| `PUMP_UPDATE_BIDASK` | 收到新的买/卖价 Tick | `TickInfoLast()` / `SymbolInfoUpdated()` |
| `PUMP_UPDATE_NEWS` | 新的新闻主题 | 在扩展模式下从 data 读取 `NewsTopic*` |
| `PUMP_UPDATE_NEWS_BODY` | 新闻正文已就绪 | 读取新闻正文 |
| `PUMP_UPDATE_NEWS_NEW` | 新格式新闻 | 读取 `NewsTopicNew*` |
| `PUMP_UPDATE_MAIL` | 新的内部邮件 | 从 data 读取 `MailBox*` |
| `PUMP_UPDATE_TRADES` | 交易已添加/修改/平仓 | `TradesGet()` / `TradesGetBy*()` / `TradeRecordGet()` + `SummaryGetAll()` + `ExposureGet()` |
| `PUMP_UPDATE_REQUESTS` | 新的交易商队列请求 | `RequestsGet()` / `RequestInfoGet()` |
| `PUMP_UPDATE_PLUGINS` | 插件配置已变更 | `PluginsGet()` / `PluginParamGet()` |
| `PUMP_UPDATE_ACTIVATION` | 触发了止损/止盈/强平 | `TradesGet()` → 检查 `TradeRecord::activation` 标志 |
| `PUMP_UPDATE_MARGINCALL` | 保证金预警事件 | `MarginsGet()` → 对 `MARGINLEVEL_STOPOUT` 账户调用 `MarginLevelGet()` |
| `PUMP_STOP_PUMPING` | Pumping 已结束（断开连接） | 重新连接、重新登录并重启 Pumping |

### 激活标志（`TradeRecord::activation`）

| 标志 | 含义 |
|------|---------|
| `ACTIVATION_SL` | 止损已触发 |
| `ACTIVATION_TP` | 止盈已触发 |
| `ACTIVATION_PENDING` | 挂单已触发 |
| `ACTIVATION_SL_ROLLBACK` | 止损触发已回滚 |
| `ACTIVATION_TP_ROLLBACK` | 止盈触发已回滚 |
| `ACTIVATION_PENDING_ROLLBACK` | 挂单回滚 |
| `ACTIVATION_STOPOUT` | 已触发强平 |
| `ACTIVATION_STOPOUT_ROLLBACK` | 强平已回滚 |

处理回滚后，调用 `TradeClearRollback(ticket)` 清除标志。

---

## 保证金与强平处理

```c
// 在 PUMP_UPDATE_TRADES 时：刷新所有保证金数据
int n = 0;
MarginLevel* margins = manager->MarginsGet(&n);
manager->MemFree(margins);

// 在 PUMP_UPDATE_MARGINCALL 时：检查各账户是否触及强平水平
// MarginLevelGet 对无持仓账户返回 RET_ERROR——这是正常的，跳过即可
MarginLevel level = {0};
int ret = manager->MarginLevelGet(login, &level);
if (ret == RET_OK && level.level == MARGINLEVEL_STOPOUT) {
    // 触发强平流程（默认：关闭最亏损持仓）
}

// 可选：在每个 Tick（PUMP_UPDATE_BIDASK）时监控 margin_free
// 对每个被跟踪账户调用 MarginLevelGet 检查当前 margin_free
```

> **自定义强平策略：** 若需采用「关闭最亏损持仓」以外的方式处理强平，收到 `PUMP_UPDATE_MARGINCALL` 后：
> 1. 调用 `MarginsGet()` 获取所有保证金级别
> 2. 筛选状态为 `MARGINLEVEL_STOPOUT` 的账户
> 3. 对筛选出的登录号调用 `TradesGetByLogin()` 获取持仓列表
> 4. 依据自定义规则选择并平仓目标持仓

---

## 盈亏计算

```c
TradeRecord trade = {0};
COPY_STR(trade.symbol, "EURUSD");
trade.login       = 5555;
trade.volume      = 100;       // 1.00 手
trade.cmd         = OP_BUY;
trade.open_price  = 1.0000;
trade.close_price = 1.2000;

// 以账户货币填充 trade.profit
manager->TradeCalcProfit(&trade);
printf("Profit: %.2f\n", trade.profit);
```

---

## 数据结构参考

### 配置结构体

| 结构体 | 用途 |
|-----------|---------|
| `ConAccess` | 防火墙 IP 规则 |
| `ConCommon` | 系统级平台配置 |
| `ConTime` | 服务器时间配置 |
| `ConBackup` | 备份设置 |
| `ConFeeder` | 数据源配置 |
| `ConGroupSec` | 客户端分组内的品种设置 |
| `ConGroupMargin` | 分组的品种掉期和保证金设置 |
| `ConGroup` | 完整客户端分组配置 |
| `ConHoliday` | 节假日条目 |
| `LiveInfoFile` | LiveUpdate 文件描述 |
| `ConLiveUpdate` | LiveUpdate 组件配置 |
| `ConManagerSec` | 按品种组和交易量的交易商路由 |
| `ConManager` | 管理员账户数据和权限 |
| `ConSession` | 单个报价或交易会话 |
| `ConSessions` | 品种的所有报价/交易会话 |
| `ConSymbol` | 完整金融工具配置 |
| `ConSymbolGroup` | 品种分组描述 |
| `ConGatewayAccount` | STP 网关账户 |
| `ConGatewayMarkup` | STP 网关价格校正规则 |
| `ConGatewayRule` | STP 网关请求路由规则 |
| `ConDataServer` | 数据中心配置 |
| `ConSync` | 历史同步配置 |
| `ConPlugin` | 服务器插件配置 |
| `ConPluginParam` | 服务器插件参数 |

### 交易结构体

| 结构体 | 用途 |
|-----------|---------|
| `TradeTransInfo` | 交易事务参数（用于 `TradeTransaction`） |
| `RequestInfo` | 客户端交易请求（交易商队列 / Pumping） |
| `TradeRecord` | 完整交易/订单记录 |
| `MarginLevel` | 客户端保证金状态 |

### 用户结构体

| 结构体 | 用途 |
|-----------|---------|
| `UserRecord` | 完整客户端账户记录 |
| `UserInfo` | 用于传输的简要客户端记录 |
| `OnlineRecord` | 在线连接信息 |
| `BalanceDiff` | 余额检查结果 |
| `GroupCommandInfo` | 分组操作结果 |

### 价格数据结构体

| 结构体 | 用途 |
|-----------|---------|
| `RateInfo` | OHLC K 线（开/高/低/收/量） |
| `TickAPI` | 通用 Tick 描述 |
| `ChartInfo` | K 线请求参数 |
| `TickRecord` | 数据源或交易商添加的 Tick |
| `TickRequest` | Tick 请求参数 |
| `TickInfo` | 品种最新 Tick |

### 品种结构体

| 结构体 | 用途 |
|-----------|---------|
| `SymbolInfo` | 简要市场观察品种数据（买/卖价/标志） |
| `SymbolSummary` | 客户端总持仓 + 经纪商对冲持仓 |
| `SymbolProperties` | 可编辑的市场观察品种设置 |
| `ExposureValue` | 客户端资产和公司对冲资产描述 |

### 邮件与新闻结构体

| 结构体 | 用途 |
|-----------|---------|
| `MailBoxHeader` | 内部邮件头部信息 |
| `NewsTopic` | 新闻条目描述 |
| `NewsTopicNew` | 增强格式的新闻 |

### 报表结构体

| 结构体 | 用途 |
|-----------|---------|
| `DailyReport` | 日账户状态报表 |
| `StateReport` | 日报的最终交易状态 |
| `ReportGroupRequest` | 自定义报表请求参数 |
| `DailyGroupRequest` | 日报请求参数 |
| `GroupState` | 日报生成的分组描述 |
| `OverNightData` | 掉期计算数据 |
| `ReportGroupBrief` | 报表中的账户集合 |
| `RepGeneratorInfo` | 报表 DLL 描述 |
| `ReportParams` | 报表生成参数 |

### 数据源结构体

| 结构体 | 用途 |
|-----------|---------|
| `FeedTick` | 来自数据源或交易商的 Tick |
| `FeedData` | 数据源输出数据 |
| `FeedNews` | 来自数据源的增强格式新闻 |
| `FeedDescription` | 数据源信息（含 DLL 详情） |
| `ServerFeed` | 数据源信息（服务器格式） |

### 日志结构体

| 结构体 | 用途 |
|-----------|---------|
| `LogInfo` | 日志条目描述 |
| `LogRequest` | 日志请求参数 |
| `ServerLog` | 服务器日志条目 |

### 插件结构体

| 结构体 | 用途 |
|-----------|---------|
| `PluginInfo` | 插件描述 |
| `PluginCfg` | 插件参数描述 |

### 辅助结构体

| 结构体 | 用途 |
|-----------|---------|
| `PerformanceInfo` | 服务器性能监控数据 |
| `BackupInfo` | 账户或订单的备份元数据 |
| `TradeRestoreResult` | 备份恢复操作结果 |

---

## Python 封装 DLL 原理详解

> 本节说明 `server/mt4_manager.py` 和 `server/mt4_types.py` 如何用 Python ctypes 封装 MT4 Manager API 的 C++ DLL，以及背后涉及的每个底层机制。

---

### 1. C++ 纯虚接口的内存布局

MT4 Manager API 采用 **COM-style 纯虚接口**。`CManagerInterface` 继承自一个纯虚基类，所有方法都是 `virtual`：

```cpp
// MT4ManagerAPI.h (节选)
class CManagerInterface {
public:
    virtual MTAPIRES __stdcall QueryInterface(...)   = 0;  // vtable[0]
    virtual UINT     __stdcall AddRef()              = 0;  // vtable[1]
    virtual UINT     __stdcall Release()             = 0;  // vtable[2]
    virtual void     __stdcall MemFree(void* ptr)    = 0;  // vtable[3]
    // ...
    virtual MTAPIRES __stdcall Connect(LPCSTR server)= 0;  // vtable[6]
    virtual MTAPIRES __stdcall Login(int login, LPCSTR pass) = 0; // vtable[9]
    // ...
};
```

C++ 编译器为每个含虚函数的类生成一张 **vtable（虚函数表）**：

```
内存中 CManagerInterface 对象的布局:
┌─────────────────────┐
│  vtable 指针 (8字节) │  ← 对象首8字节就是指向 vtable 的指针
├─────────────────────┤
│  成员变量 ...        │
└─────────────────────┘

vtable 本身:
┌───────────────┬────────────────────────────────┐
│ vtable[0]     │ → QueryInterface 函数地址       │
│ vtable[1]     │ → AddRef 函数地址               │
│ vtable[2]     │ → Release 函数地址              │
│ vtable[3]     │ → MemFree 函数地址              │
│ vtable[4]     │ → ErrorDescription 函数地址    │
│ vtable[5]     │ → WorkingDirectory 函数地址    │
│ vtable[6]     │ → Connect 函数地址             │
│ vtable[7]     │ → Disconnect 函数地址          │
│ vtable[8]     │ → IsConnected 函数地址         │
│ vtable[9]     │ → Login 函数地址               │
│    ...        │    ...                         │
│ vtable[194]   │ → 最后一个方法地址             │
└───────────────┴────────────────────────────────┘
```

**关键规律：vtable 索引 = 该方法在类中虚函数声明的顺序（从 0 开始），且跨 build 版本可能变化。**

---

### 2. Python 如何读取 vtable 并调用函数

`create()` 方法从 DLL 获取对象指针，再读出 vtable 地址：

```python
ptr = MtManCreate(0)            # ptr 是 CManagerInterface* (void*)
vtable_pp = ctypes.cast(ptr, ctypes.POINTER(ctypes.c_void_p))
self._vtable = vtable_pp[0]     # 对象第一个字（8字节）就是 vtable 指针
```

`_call()` 方法通过 vtable 索引 `vi` 定位函数地址，构造调用类型，然后调用：

```python
def _call(self, vi: int, restype, *args, argtypes=()):
    vtable_ptr = ctypes.cast(self._vtable, ctypes.POINTER(ctypes.c_void_p))
    func_addr  = vtable_ptr[vi]                              # 取第 vi 个函数地址
    proto = FUNCTYPE(restype, ctypes.c_void_p, *argtypes)    # 构造函数类型
    fn    = proto(func_addr)                                 # 绑定到地址
    return fn(self._ptr, *args)                              # 调用: this + 参数
```

等价的 C++ 调用链：
```
Python: self._call(VI_CONNECT=6, c_int, b"127.0.0.1:443", argtypes=(c_char_p,))
    ↓
C++:    pMgr->Connect("127.0.0.1:443")
    ↓
汇编:   call [vtable + 6*8]   # 64位; 32位为 6*4
```

---

### 3. `__stdcall` 调用约定

C++ 方法使用 `__stdcall`，与默认的 `__cdecl` 区别在于**由被调用方（callee）而非调用方（caller）清理栈帧**。

| 约定 | 栈清理方 | 参数顺序 | 用途 |
|------|----------|----------|------|
| `__cdecl` | 调用方 | 右→左压栈 | C 标准库默认 |
| `__stdcall` | 被调用方 | 右→左压栈 | Win32 API、COM 接口 |
| `__thiscall` | 被调用方 | 右→左，this 在 ECX | C++ 普通成员函数 |

MT4 API 虽然是 C++ 虚函数，但用 `__stdcall` 修饰（而不是默认的 `__thiscall`），因此 `this` 指针也像普通参数一样压入栈，这使 ctypes 能够正确模拟：

```python
# Windows 下必须用 WINFUNCTYPE（对应 __stdcall），不能用 CFUNCTYPE（对应 __cdecl）
FUNCTYPE = ctypes.WINFUNCTYPE

# 函数类型: 返回 int, 第一个参数固定是 void*（this 指针）, 后跟业务参数
proto = FUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_char_p)
fn    = proto(func_addr)
ret   = fn(self._ptr, b"127.0.0.1:443")
#         ↑ this     ↑ server 参数
```

---

### 4. `#pragma pack` 与 `_pack_ = 1`

C++ 结构体默认会在字段之间插入 **对齐填充（padding）** 使访问更快，但 MT4 使用 `#pragma pack(push,1)` 取消了填充：

```cpp
// MT4ManagerAPI.h
#pragma pack(push,1)
struct TradeTransInfo {
    UCHAR  type;          // 1 字节，offset=0
    char   flags;         // 1 字节，offset=1
    short  cmd;           // 2 字节，offset=2  ← 没有填充！
    int    order;         // 4 字节，offset=4
    int    orderby;       // 4 字节，offset=8
    char   symbol[12];    // 12 字节，offset=12
    // ... 共 96 字节
};
#pragma pack(pop)
```

Python ctypes 用 `_pack_ = 1` 对应：

```python
class TradeTransInfo(ctypes.Structure):
    _pack_ = 1             # 对应 #pragma pack(push,1)
    _fields_ = [
        ("type",     ctypes.c_ubyte),    # 1 字节 → UCHAR
        ("flags",    ctypes.c_byte),     # 1 字节 → char
        ("cmd",      ctypes.c_short),    # 2 字节 → short  ← 注意不是 int！
        ("order",    ctypes.c_int),      # 4 字节 → int
        ("orderby",  ctypes.c_int),      # 4 字节 → int
        ("symbol",   ctypes.c_char * 12),# 12 字节 → char[12]
        # ...
    ]
```

**如果漏写 `_pack_ = 1`，Python 会默认插入对齐填充，结构体大小和字段偏移都会与 DLL 不匹配，导致读取数据错乱或崩溃。**

---

### 5. 类型对应关系（C++ → ctypes）

| C++ 类型 | ctypes 类型 | 大小 | 注意事项 |
|----------|-------------|------|----------|
| `int` | `c_int` | 4 字节 | |
| `UINT` / `unsigned int` | `c_uint` | 4 字节 | |
| `short` | `c_short` | 2 字节 | **容易误用 c_int** |
| `char` | `c_byte` / `c_char` | 1 字节 | `c_char` 用于字符串 |
| `UCHAR` / `unsigned char` | `c_ubyte` | 1 字节 | |
| `double` | `c_double` | 8 字节 | |
| `float` | `c_float` | 4 字节 | |
| `BOOL` / `int` | `c_int` | 4 字节 | **不要用 c_bool（1字节）** |
| `__time32_t` | `c_uint` | 4 字节 | 32位时间戳，非64位 |
| `char[N]` | `c_char * N` | N 字节 | 自动处理 null 终止 |
| `void*` / 指针 | `c_void_p` | 4/8 字节 | 依平台 |
| `LPCSTR` (const char*) | `c_char_p` | 4/8 字节 | |
| `MTAPIRES` (int) | `c_int` | 4 字节 | 返回码，参见返回码表 |

**特别注意 `RateInfo` 的 OHLC 字段：**

```cpp
// MT4ManagerAPI.h
struct RateInfo {
    __time32_t ctm;    // 时间
    int        open;   // 开盘价（整数点位！非浮点价格）
    USHORT     high;   // 高于 open 的偏移，单位：点
    USHORT     low;    // 低于 open 的偏移（正值表示更低）
    int        close;  // 收盘价与 open 的偏移
    double     vol;    // 成交量
};
```

OHLC 不是双精度浮点，是**整数点位**，需结合 `ConSymbol.digits` 转换为真实价格：
```python
real_price = rate.open / (10 ** digits)
```

---

### 6. 返回指针与内存所有权

许多 API 函数返回 `void*`（指向 API 内部分配的数据数组）。**调用方必须用 `MemFree()` 释放**，否则内存泄漏。

```python
def trades_get(self) -> List[TradeRecord]:
    total = ctypes.c_int(0)
    ptr = self._call(VI_TRADES_GET, ctypes.c_void_p,
                     ctypes.byref(total),
                     argtypes=(ctypes.POINTER(ctypes.c_int),))
    return self._read_array(ptr, TradeRecord, total.value)  # ← 内部调用 MemFree

def _read_array(self, ptr, ctype, count: int, owned=True) -> list:
    if not ptr or count <= 0:
        return []
    try:
        arr = ctypes.cast(ptr, ctypes.POINTER(ctype * count)).contents
        return list(arr)      # 深拷贝到 Python 列表
    finally:
        if owned and ptr:
            self.mem_free(ptr) # 释放 DLL 分配的内存
```

**部分函数返回指向 DLL 内部静态对象的指针（如 `ErrorDescription`、`MarginLevelGet` 的某些重载）——这些指针不需要也不能调用 `MemFree`。** 判断依据：看 C++ 头文件注释或文档中是否说明返回值需要释放。

---

### 7. 传递结构体给 DLL

需要传结构体指针时，用 `ctypes.byref()` 获取 C 级指针（比 `ctypes.pointer()` 开销小）：

```python
trans = TradeTransInfo()
trans.type    = TT_BR_ORDER_OPEN
trans.cmd     = OP_BUY
trans.orderby = 12345
trans.symbol  = b"EURUSD"
trans.volume  = 100        # 1.00 手
trans.price   = 1.08500

# 等价 C++: manager->TradeTransaction(&trans, NULL, 0)
ret = self._call(VI_TRADE_TRANSACTION, ctypes.c_int,
                 ctypes.byref(trans),       # const TradeTransInfo*
                 ctypes.c_void_p(0),        # const double* prices = NULL
                 ctypes.c_int(0),           # int count = 0
                 argtypes=(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int))
```

---

### 8. vtable 索引与 build 版本

**这是最容易出错的地方。** vtable 索引由头文件中虚函数的声明顺序决定。MetaQuotes 在新 build 中会在 vtable **中间**插入新方法，导致后续所有方法的索引全部偏移。

```
build 1090:  vtable[105] = TradeTransaction
build 1270:  vtable[100] = TradeTransaction  ← 中间插入了5个新方法
```

本项目的 vtable 常量基于 `api/MT4ManagerAPI.h`（**build 1090**）。验证方法：

```bash
# 查看头文件中所有虚函数并编号（0-based）
grep -n "virtual.*__stdcall" api/MT4ManagerAPI.h | awk '{print NR-1, $0}'
```

输出第一列即为该方法在 vtable 中的索引。

**如果生产服务器的 DLL 是其他 build，必须从服务器 `api/` 目录复制对应的 `.dll` 和 `.h`，然后重新对照校准所有 `VI_*` 常量。**

---

### 9. 回调函数

Pumping 和 Dealer 模式需要向 DLL 传入 Python 回调。**回调必须用 `WINFUNCTYPE`（`__stdcall`）包装，防止栈帧被 DLL 错误清理。**

```python
# 扩展 Pumping 回调签名:
# void __stdcall callback(int code, int type, void* data, void* param)
PUMPING_NOTIFY_FUNC = ctypes.WINFUNCTYPE(
    None,                # 返回 void
    ctypes.c_int,        # code
    ctypes.c_int,        # type (TRANS_ADD / TRANS_UPDATE / TRANS_DELETE)
    ctypes.c_void_p,     # data (根据 code 强转为不同结构体指针)
    ctypes.c_void_p,     # param (用户自定义参数)
)

@PUMPING_NOTIFY_FUNC
def on_pump(code, trans_type, data, param):
    if code == PUMP_UPDATE_TRADES and data:
        trade = ctypes.cast(data, ctypes.POINTER(TradeRecord)).contents
        print(f"Trade update: #{trade.order} login={trade.login}")

# 传入回调地址（不是 Python 函数对象，是 ctypes 包装后的 c_void_p）
self._call(VI_PUMPING_SWITCH_EX, ctypes.c_int,
           on_pump, ctypes.c_int(0), ctypes.c_void_p(0),
           argtypes=(ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p))
```

**必须保持回调对象在整个 Pumping 期间存活（赋值给成员变量 `self._pump_cb`），否则 GC 回收后 DLL 调用的是悬空指针，导致段错误/崩溃。**

---

### 10. 常见坑汇总

| 错误 | 现象 | 正确做法 |
|------|------|----------|
| vtable 索引用了错误 build 的值 | 调用错误函数，随机崩溃或返回乱码 | 用 `grep + awk` 从实际 `.h` 文件编号 |
| 忘写 `_pack_ = 1` | 结构体字段偏移错乱，读取数据全是垃圾 | 所有对应 `pack(push,1)` 的结构体都加 `_pack_ = 1` |
| 用 `c_int` 代替 `c_short` (如 `cmd` 字段) | 结构体后续字段偏移全部错误，96字节变118字节 | 对照头文件逐字段核对类型和大小 |
| 用 `c_bool` 传 `BOOL` 参数 | 只传1字节，栈污染，函数读到错误值 | 用 `c_int(1)` / `c_int(0)` 代替 `c_bool` |
| `c_double` 用于 `RateInfo.open/high/low/close` | 价格读取全是 NaN 或无意义浮点数 | 这些字段是 **整数点位**，用 `c_int` / `c_ushort` |
| 忘记 `__time32_t` 是 32 位 | 时间戳截断成负数或错误值 | 用 `c_uint`（4字节），不是 `c_long`（8字节） |
| 回调用 `CFUNCTYPE`（`__cdecl`）而不是 `WINFUNCTYPE`（`__stdcall`）| 调用返回后栈指针不对，随机崩溃 | Pumping/Dealer 回调必须用 `WINFUNCTYPE` |
| 不释放 API 返回的指针 | 内存泄漏，长期运行后 OOM | 每次调用后 `MemFree(ptr)` |
| 释放不该释放的静态指针 | 堆损坏，后续随机崩溃 | 只对动态分配的数组调用 `MemFree` |
| 回调被 GC 回收 | Pumping 期间随机段错误 | 把回调赋给成员变量 `self._pump_cb = cb` 保活 |
| 缺少参数（如 `ChartRequest` 的 `timesign`）| 参数全部偏移，返回错值或崩溃 | 严格对照头文件每个参数，包括输出参数 |

---

## 返回码参考

大多数 API 函数返回 `int`，务必检查返回值。使用 `manager->ErrorDescription(code)` 获取人类可读文本。

### 成功完成（0–1）

| 常量 | 值 | 说明 |
|----------|-------|-------------|
| `RET_OK` | 0 | 成功完成 |
| `RET_OK_NONE` | 1 | 成功——无数据返回 |

### 通用错误（2–63）

| 常量 | 值 | 说明 |
|----------|-------|-------------|
| `RET_ERROR` | 2 | 通用错误 |
| `RET_INVALID_DATA` | 3 | 无效数据 / 参数 |
| `RET_TECH_PROBLEM` | 4 | 服务器技术错误 |
| `RET_OLD_VERSION` | 5 | 终端版本过旧 |
| `RET_NO_CONNECT` | 6 | 无连接 |
| `RET_NOT_ENOUGH_RIGHTS` | 7 | 权限不足 |
| `RET_TOO_FREQUENT` | 8 | 请求过于频繁 |
| `RET_MALFUNCTION` | 9 | 操作无法完成 |
| `RET_GENERATE_KEY` | 10 | 需要生成密钥 |
| `RET_SECURITY_SESSION` | 11 | 连接使用扩展认证 |
| `RET_INVALID_COMPANY` | 15 | 公司名称与许可证或白标不匹配 |

### 账户状态（64–127）

| 常量 | 值 | 说明 |
|----------|-------|-------------|
| `RET_ACCOUNT_DISABLED` | 64 | 账户已禁用 |
| `RET_BAD_ACCOUNT_INFO` | 65 | 无效账户信息 |
| `RET_PUBLIC_KEY_MISSING` | 66 | 未找到公钥 |

### 交易请求（≥ 128）

| 常量 | 值 | 说明 |
|----------|-------|-------------|
| `RET_TRADE_TIMEOUT` | 128 | 请求超时 |
| `RET_TRADE_BAD_PRICES` | 129 | 无效价格 |
| `RET_TRADE_BAD_STOPS` | 130 | 无效止损水平 |
| `RET_TRADE_BAD_VOLUME` | 131 | 无效交易量 |
| `RET_TRADE_MARKET_CLOSED` | 132 | 市场已关闭 |
| `RET_TRADE_DISABLE` | 133 | 交易已禁用 |
| `RET_TRADE_NO_MONEY` | 134 | 资金不足 |
| `RET_TRADE_PRICE_CHANGED` | 135 | 价格已变动 |
| `RET_TRADE_OFFQUOTES` | 136 | 无报价（离市） |
| `RET_TRADE_BROKER_BUSY` | 137 | 服务器/交易商繁忙 |
| `RET_TRADE_REQUOTE` | 138 | 重新报价响应 |
| `RET_TRADE_ORDER_LOCKED` | 139 | 订单已锁定——由另一交易商处理中 |
| `RET_TRADE_LONG_ONLY` | 140 | 仅允许买入订单 |
| `RET_TRADE_TOO_MANY_REQ` | 141 | 该登录号请求过多（队列超过 16 个） |
| `RET_TRADE_ACCEPTED` | 142 | 请求已接受并排队 |
| `RET_TRADE_PROCESS` | 143 | 请求已被交易商接受 |
| `RET_TRADE_USER_CANCEL` | 144 | 请求已被客户端取消 |
| `RET_TRADE_MODIFY_DENIED` | 145 | 订单无法修改——距市价过近 |
| `RET_TRADE_CONTEXT_BUSY` | 146 | 交易上下文繁忙（仅客户端终端） |
| `RET_TRADE_EXPIRATION_DENIED` | 147 | 到期时间已过 |
| `RET_TRADE_TOO_MANY_ORDERS` | 148 | 开放订单过多 |
| `RET_TRADE_HEDGE_PROHIBITED` | 149 | 该分组禁止对冲 |
| `RET_TRADE_PROHIBITED_BY_FIFO` | 150 | 请求违反 FIFO 规则 |
