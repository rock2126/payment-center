# MT4 Manager API — Complete Reference

> Source: [MetaQuotes Support — MT4 Manager API](https://support.metaquotes.net/en/docs/mt4/api/manager_api)  
> Scraped via MCP Chrome DevTools. All sub-pages included.  
> Last updated: 2026-04-08

---

## Table of Contents

1. [Development Features](#development-features)
2. [DLL Library](#dll-library)
3. [Architecture — CManagerInterface States](#architecture--cmanagerinterface-states)
4. [Application Lifecycle](#application-lifecycle)
5. [Exported Functions and Factory](#exported-functions-and-factory)
6. [Common Functions](#common-functions)
7. [Connecting to the Server](#connecting-to-the-server)
8. [Configuration Databases](#configuration-databases)
9. [Server Management](#server-management)
10. [Price Data](#price-data)
11. [Data Feeds](#data-feeds)
12. [Backup](#backup)
13. [Trading](#trading)
14. [Dealings (Dealer Mode)](#dealings-dealer-mode)
15. [Users](#users)
16. [Online Connections](#online-connections)
17. [Symbols](#symbols)
18. [Mail, News and Notifications](#mail-news-and-notifications)
19. [Reports](#reports)
20. [Summary Positions](#summary-positions)
21. [Exposure](#exposure)
22. [Protocol Extension](#protocol-extension)
23. [Pumping Mode](#pumping-mode)
24. [Extended Pumping (PumpingSwitchEx)](#extended-pumping-pumpingswitchex)
25. [Pumping Codes Reference](#pumping-codes-reference)
26. [Margin and Stop-Out Handling](#margin-and-stop-out-handling)
27. [Profit Calculation](#profit-calculation)
28. [Structures Reference](#structures-reference)
29. [Return Codes Reference](#return-codes-reference)

---

## Development Features

Important notes that apply to **all** MT4 API implementations:

### 32-bit `time_t`
MT4 API uses **32-bit `time_t`**. Recent MSVC defaults to 64-bit. Always add:
```c
#define _USE_32BIT_TIME_T
```
to your project preprocessor definitions.

### Volume / Lot Specification
In all functions and structures, volume in lots is **multiplied by 100**:
- `100` = 1.00 lot
- `1`   = 0.01 lot

### Resetting Structures Before Use
Always zero-initialize structures before using them:
```c
UserRecord uinf = {0};
```

### Reserved Fields
Many structures have reserved fields. **Do not use them** — MetaQuotes may remove or replace them at any time.

### DEF File for Plugins / DataFeed DLLs
When developing Server API plugins or DataFeed DLLs, include a `.def` file listing all exported functions:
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

## DLL Library

| Item | Details |
|------|---------|
| **32-bit DLL** | `mtmanapi.dll` — **recommended**, full functionality |
| **64-bit DLL** | `mtmanapi64.dll` — "provided as is"; **missing**: `MailsRequest`, `MailSend`, `NewsSend`, `NewsGet`, `NewsTopicGet`, `NewsBodyGet` |
| **C/C++ header** | `MT4ManagerAPI.h` — single header describing the entire API |
| **Delphi header** | `ManagerAPI.pas` |
| **Location on server** | `<MT4AdminInstallDir>\api\` |
| **Distribution** | Bundled with MT4 Administrator terminal, updated via LiveUpdate. **Not available as a separate download.** |
| **Example programs** | `ManagerAPIAdmin`, `ManagerAPISample`, `ManagerAPITrade`, `DelphiSample`, `DelphiPumping` |

---

## Architecture — CManagerInterface States

`CManagerInterface` operates in exactly **one of three mutually exclusive states**:

| State | Description |
|-------|-------------|
| **Direct connection** | Default. Admin commands, backups, direct DB access, symbols, mail/news (32-bit only). |
| **Pumping** | Server pushes real-time updates to client via callback. Cannot issue direct DB calls in this state. |
| **Dealing** | Client trade request processing. Application pulls requests from server queue. |

---

## Application Lifecycle

```c
#include "MT4ManagerAPI.h"

// 1. Create interface (factory auto-loads 32/64-bit DLL)
CManagerFactory factory;
factory.WinsockStartup();
CManagerInterface* manager = factory.Create(ManAPIVersion);

// 2. Set working directory (logs, cache)
manager->WorkingDirectory("C:\\MyApp\\");

// 3. Connect (default MT4 port = 443)
int res = manager->Connect("192.168.1.1:443");

// 4. Authenticate
res = manager->Login(123, "password");

// 5. Work ...

// 6. Free returned data pointers
manager->MemFree(dataPtr);

// 7. Release interface
manager->Release();
```

**Important rules:**
- Always call `MemFree(ptr)` on any pointer returned by an API function.
- Use `ErrorDescription(code)` to get human-readable error text.
- Call `Ping()` every ~30 seconds to maintain the connection.
- Reconnect and re-login if `IsConnected()` returns false.
- A connection in Pumping or Dealing mode cannot issue direct DB requests — use separate pooled connections.

---

## Exported Functions and Factory

| Function / Class | Purpose |
|-----------------|---------|
| `MtManVersion()` | Returns API library version and build number |
| `MtManCreate(version)` | Creates and returns a `CManagerInterface*` instance |
| `CManagerFactory` | C++ helper class in `MT4ManagerAPI.h` that auto-loads correct DLL and wraps exported functions |

---

## Common Functions

| Function | Purpose |
|----------|---------|
| `QueryInterface` | Returns ptr to Manager API object interfaces |
| `AddRef` | Increments reference counter on the interface |
| `Release` | Deletes the Manager interface (call when done) |
| `MemFree(ptr)` | Releases memory block returned by API calls |
| `ErrorDescription(code)` | Returns text description for an error code |
| `WorkingDirectory(path)` | Sets working directory for logs/cache |
| `PumpingSwitch(callback/hwnd)` | Switches to basic pumping mode |
| `PumpingSwitchEx(callback, param)` | Switches to extended pumping mode |
| `BytesSent()` | Total bytes sent over network this session |
| `BytesReceived()` | Total bytes received this session |
| `LogsOut(msg)` | Log a message via Manager API logging |
| `LogsMode(mode)` | Select log operation mode |
| `LicenseCheck(feature)` | Check application license for a feature |

---

## Connecting to the Server

| Function | Purpose |
|----------|---------|
| `Connect(server)` | Connect to trading server (`"host:port"`, default port 443) |
| `Disconnect()` | Disconnect from server |
| `IsConnected()` | Returns connection state (bool) |
| `Login(login, password)` | Authenticate with manager account |
| `LoginSecured(...)` | RSA key authentication — **obsolete** |
| `KeysSend(...)` | Send RSA public key — **obsolete** |
| `Ping()` | Keepalive / test connection |
| `PasswordChange(password, isInvestor)` | Change manager password |
| `ManagerRights()` | Returns `ConManager` struct with permissions |

---

## Configuration Databases

Provides read/write access to all trading server settings. Most functions require `ConManager::admin` permission.

### Firewall Configuration

A firewall blocks connections from unwanted IP ranges. **The last matching rule wins**, except for always-allowed addresses. Rule position determines priority.

| Function | Purpose |
|----------|---------|
| `CfgRequestAccess(count*)` | Gets all firewall rules (`ConAccess[]`) |
| `CfgUpdateAccess(config)` | Adds or updates a firewall rule |
| `CfgDeleteAccess(index)` | Deletes a firewall rule by index |
| `CfgShiftAccess(from, to)` | Changes position of a firewall rule |

### Common Configuration

System-wide settings (license info, component update mode).

| Function | Purpose |
|----------|---------|
| `CfgRequestCommon(config*)` | Gets the common platform configuration (`ConCommon`) |
| `CfgUpdateCommon(config)` | Sets the common platform configuration |
| `ManagerCommon(config*)` | Gets common configuration (alternative method) |

### Time Configuration

| Function | Purpose |
|----------|---------|
| `CfgRequestTime(config*)` | Gets platform time configuration (`ConTime`) |
| `CfgUpdateTime(config)` | Sets platform time configuration |

### Backup Configuration

| Function | Purpose |
|----------|---------|
| `CfgRequestBackup(config*)` | Gets backup configuration (`ConBackup`) |
| `CfgUpdateBackup(config)` | Sets backup configuration |

### Data Feed Configuration

| Function | Purpose |
|----------|---------|
| `CfgRequestFeeder(count*)` | Gets all data feed configurations (`ConFeeder[]`) |
| `CfgUpdateFeeder(config)` | Adds or updates a data feed configuration |
| `CfgDeleteFeeder(index)` | Deletes a data feed configuration by index |
| `CfgShiftFeeder(from, to)` | Changes position of a data feed configuration |

### Group Configuration

| Function | Purpose |
|----------|---------|
| `CfgRequestGroup(count*)` | Gets all group configurations (`ConGroup[]`) |
| `CfgUpdateGroup(config)` | Adds or updates a group configuration |
| `CfgDeleteGroup(index)` | Deletes a group configuration by index |
| `CfgShiftGroup(from, to)` | Moves group configuration position |
| `GroupsRequest(count*)` | Gets group configs directly from server |
| `GroupsGet(count*)` | Gets group configs in pumping mode |
| `GroupRecordGet(name)` | Gets single group config by name in pumping |

### Holiday Configuration

| Function | Purpose |
|----------|---------|
| `CfgRequestHoliday(count*)` | Gets all holiday configurations (`ConHoliday[]`) |
| `CfgUpdateHoliday(config)` | Adds or updates a holiday |
| `CfgDeleteHoliday(index)` | Deletes a holiday by index |
| `CfgShiftHoliday(from, to)` | Changes position of a holiday |

### Live Update Configuration

> `CfgUpdateLiveUpdate`, `CfgDeleteLiveUpdate`, `CfgShiftLiveUpdate` are **obsolete and not used**.

| Function | Purpose |
|----------|---------|
| `CfgRequestLiveUpdate(count*)` | Gets Live Update configurations (`ConLiveUpdate[]`) |

### Manager Configuration

| Function | Purpose |
|----------|---------|
| `CfgRequestManager(count*)` | Gets all manager configurations (`ConManager[]`) |
| `CfgUpdateManager(config)` | Adds or updates a manager account |
| `CfgDeleteManager(index)` | Deletes a manager account by index |
| `CfgShiftManager(from, to)` | Changes position of a manager in the list |

### Symbol Configuration

| Function | Purpose |
|----------|---------|
| `CfgRequestSymbol(count*)` | Gets all symbol configurations (`ConSymbol[]`) |
| `CfgUpdateSymbol(config)` | Adds or updates a symbol |
| `CfgDeleteSymbol(index)` | Deletes a symbol by index |
| `CfgShiftSymbol(from, to)` | Changes position of a symbol |
| `CfgRequestSymbolGroup(count*)` | Gets all symbol group descriptions (`ConSymbolGroup[]`) |
| `CfgUpdateSymbolGroup(index, config)` | Creates or modifies a symbol group at position |
| `SymbolsGroupsGet(count*)` | Gets symbol groups in pumping mode |

### Gateway Configuration (STP)

| Function | Purpose |
|----------|---------|
| `CfgRequestGatewayAccount(count*)` | Gets STP gateway accounts (`ConGatewayAccount[]`) |
| `CfgUpdateGatewayAccount(config)` | Adds or updates a gateway account |
| `CfgDeleteGatewayAccount(index)` | Deletes a gateway account by index |
| `CfgShiftGatewayAccount(from, to)` | Changes position of gateway account |
| `CfgRequestGatewayMarkup(count*)` | Gets price correction rules (`ConGatewayMarkup[]`) |
| `CfgUpdateGatewayMarkup(config)` | Adds or updates a price correction rule |
| `CfgDeleteGatewayMarkup(index)` | Deletes a price correction rule |
| `CfgShiftGatewayMarkup(from, to)` | Changes position of price correction rule |
| `CfgRequestGatewayRule(count*)` | Gets gateway routing rules (`ConGatewayRule[]`) |
| `CfgUpdateGatewayRule(config)` | Adds or updates a routing rule |
| `CfgDeleteGatewayRule(index)` | Deletes a routing rule by index |
| `CfgShiftGatewayRule(from, to)` | Changes position of routing rule |

### Data Center Configuration

Data Centers are MT4 access points with chart caching, used to reduce main server load and protect against DDoS.

| Function | Purpose |
|----------|---------|
| `CfgRequestDataServer(count*)` | Gets all data center configurations (`ConDataServer[]`) |
| `CfgUpdateDataServer(config)` | Adds or updates a data center |
| `CfgDeleteDataServer(index)` | Deletes a data center by index |
| `CfgShiftDataServer(from, to)` | Changes position of a data center |

### Synchronization Configuration

Synchronization solves missing price data by syncing with other servers.

| Function | Purpose |
|----------|---------|
| `CfgRequestSync(count*)` | Gets synchronization configurations (`ConSync[]`) |
| `CfgUpdateSync(config)` | Adds or updates a sync configuration |
| `CfgDeleteSync(index)` | Deletes a sync configuration by index |
| `CfgShiftSync(from, to)` | Changes position of sync configuration |

### Plugin Configuration

| Function | Purpose |
|----------|---------|
| `CfgRequestPlugin(count*)` | Gets plugin configurations including their parameters |
| `CfgUpdatePlugin(config)` | Updates plugin configuration and parameters |
| `CfgShiftPlugin(from, to)` | Changes position of a plugin in the list |
| `PluginUpdate(plugin)` | Updates plugin parameters in pumping mode |
| `PluginsGet(count*)` | Gets plugin configurations in pumping |
| `PluginParamGet(index)` | Gets plugin parameters by index |

---

## Server Management

| Function | Purpose |
|----------|---------|
| `SrvRestart()` | Restart the trading server |
| `SrvChartsSync()` | Start history synchronization on the server |
| `SrvLiveUpdateStart()` | Start LiveUpdate of the trading platform |
| `PerformanceRequest(from, to, count*)` | Get server performance monitoring data (`PerformanceInfo[]`) |
| `JournalRequest(request)` | Request server log entries |
| `ServerTime()` | Get current trading time on the server |

---

## Price Data

History price data is available as one-minute bars and ticks.

| Function | Purpose |
|----------|---------|
| `ChartRequest(info, count*)` | Get price bars of specified timeframe and symbol (`RateInfo[]`) |
| `ChartAdd(symbol, period, rates[], count)` | Add history bars for a symbol |
| `ChartUpdate(symbol, period, rates[], count)` | Edit existing history bars |
| `ChartDelete(symbol, period, from, to)` | Delete history bars in time range |
| `TicksRequest(request, count*)` | Get tick data for a symbol in a time period (`TickAPI[]`) |
| `TickInfoLast(symbol, count*)` | Get last ticks of a symbol (`TickInfo[]`) |
| `HistoryCorrect(symbol)` | Rebuild higher timeframe bars from M1 data |

---

## Data Feeds

| Function | Purpose |
|----------|---------|
| `SrvFeeders(count*)` | Get information about data feeds (`ServerFeed[]`) |
| `SrvFeederLog(name)` | Get data feed log by name |
| `SrvFeedsRestart()` | Restart all data feeds on the server |

---

## Backup

| Function | Purpose |
|----------|---------|
| `BackupInfoUsers(date, count*)` | Get info about user backup databases on server (`BackupInfo[]`) |
| `BackupInfoOrders(date, count*)` | Get info about order backup databases (`BackupInfo[]`) |
| `BackupRequestUsers(date, logins[], count)` | Request user records from a backup (`UserRecord[]`) |
| `BackupRequestOrders(date, tickets[], count)` | Request orders from a backup (`TradeRecord[]`) |
| `BackupRestoreUsers(users[], count)` | Restore user records, returns `TradeRestoreResult[]` |
| `BackupRestoreOrders(trades[], count)` | Restore orders, returns `TradeRestoreResult[]` |

> After `BackupRestoreUsers/Orders`, call `AdmBalanceFix(login)` to correct restored account balances.

---

## Trading

### Orders

#### Direct (non-pumping) access

| Function | Purpose |
|----------|---------|
| `AdmTradesRequest(groups)` | Request all orders for comma-separated groups |
| `AdmTradesDelete(tickets[], count)` | Delete orders by ticket array |
| `AdmTradeRecordModify(trade)` | Directly modify a trade record on the server |
| `TradeTransaction(trans, prices, count)` | Conduct a trade or balance operation |
| `TradesRequest(login)` | Get all open orders for a client login |
| `TradeRecordsRequest(tickets[], count)` | Get specific orders (open or closed) by tickets |
| `TradesUserHistory(login, from, to, count*)` | Get trade history for a login in a period |

#### Pumping mode access

| Function | Purpose |
|----------|---------|
| `TradesGet(count*)` | All open orders |
| `TradeRecordGet(ticket)` | Single order by ticket |
| `TradesGetBySymbol(symbol, count*)` | All open orders for a symbol |
| `TradesGetByLogin(login, group, count*)` | All open orders for a client |
| `TradesGetByMarket(count*)` | All open orders sorted by distance from market price |
| `TradeClearRollback(ticket)` | Remove rollback activation flags from triggered order |
| `TradesSnapshot(count*)` | Get list of all order tickets available to the manager |

#### `TradeTransaction` examples

```c
// Open a BUY position:
TradeTransInfo trans = {0};
trans.type    = TT_BR_ORDER_OPEN;
trans.cmd     = OP_BUY;
trans.orderby = clientLogin;
COPY_STR(trans.symbol, "EURUSD");
trans.volume  = 100;       // 1.00 lot
trans.price   = currentAsk;
manager->TradeTransaction(&trans, NULL, 0);

// Balance credit / deposit:
memset(&trans, 0, sizeof(trans));
trans.type    = TT_BR_BALANCE;
trans.cmd     = OP_BALANCE;
trans.orderby = clientLogin;
trans.price   = 100.00;    // amount in account currency
COPY_STR(trans.comment, "Deposit");
manager->TradeTransaction(&trans, NULL, 0);
```

### Trade Requests

Pending requests in the dealer queue:

| Function | Purpose |
|----------|---------|
| `RequestsGet(count*)` | Get all pending requests from the queue (`RequestInfo[]`) |
| `RequestInfoGet(index)` | Get a specific request by queue index |

### Margin State

| Function | Purpose |
|----------|---------|
| `MarginsGet(count*)` | Get margin requirements for all clients with open positions (`MarginLevel[]`) |
| `MarginLevelGet(login, level*)` | Get margin state for a client by login in pumping |
| `MarginLevelRequest(login, level*)` | Get margin state directly from server (bypasses pumping cache) |

> **Important:** `MarginLevelGet` returns `RET_ERROR` for accounts with **no open positions** — this is normal. Ignore `RET_ERROR` when iterating all accounts.

### System Tools

| Function | Purpose |
|----------|---------|
| `TradeCheckStops(trade)` | Check stop levels for a trade |
| `TradeCalcProfit(trade)` | Calculate profit for a trade (fills `trade.profit`) |
| `TradesSnapshot(count*)` | Get list of all order tickets available to the manager |
| `TradesSyncStart` | Internal use only — do not call |
| `TradesSyncRead` | Internal use only — do not call |

---

## Dealings (Dealer Mode)

Dealing mode lets the application act as an automated dealer for client trade requests.

| Function | Purpose |
|----------|---------|
| `DealerSwitch(callback)` | Switch to dealing mode; callback receives `DEAL_*` codes |
| `DealerRequestGet(request*)` | Pull next `RequestInfo` from server queue |
| `DealerSend(prices, requote)` | Confirm or requote a request |
| `DealerReject(ticket)` | Reject a request |
| `DealerReset(ticket)` | Return request to queue for another dealer |

### Dealing callback codes

| Code | Meaning |
|------|---------|
| `DEAL_START_DEALING` | Successfully switched to dealing mode |
| `DEAL_REQUEST_NEW` | New client request arrived |
| `DEAL_STOP_DEALING` | Dealing mode stopped |

### Dealing flow example

```c
void __stdcall DealerCallback(int code, void* param) {
    CManagerInterface* mgr = (CManagerInterface*)param;
    if (code != DEAL_REQUEST_NEW) return;

    RequestInfo req = {0};
    if (mgr->DealerRequestGet(&req) != RET_OK) return;

    // Option 1: Accept at current market price
    mgr->DealerSend(prices, FALSE);

    // Option 2: Requote — set req.prices first
    // prices[0] = req.prices[0] = newBid; prices[1] = newAsk;
    // mgr->DealerSend(prices, TRUE);

    // Option 3: Reject
    // mgr->DealerReject(req.id);

    // Option 4: Return to queue
    // mgr->DealerReset(req.id);
}
manager->DealerSwitch(DealerCallback, manager);
```

---

## Users

### Admin functions

| Function | Purpose |
|----------|---------|
| `AdmUsersRequest(groups)` | Get client records by comma-separated group names |
| `AdmBalanceCheck(login)` | Check client balance against trading history (`BalanceDiff[]`) |
| `AdmBalanceFix(login)` | Correct client balance discrepancy found by `AdmBalanceCheck` |

### Direct access

| Function | Purpose |
|----------|---------|
| `UsersRequest(count*)` | Get all client records (`UserRecord[]`) |
| `UserRecordsRequest(logins[], count)` | Get specific client records by login list |
| `UserRecordNew(user)` | Create a new client account |
| `UserRecordUpdate(user)` | Update an existing client account |
| `UsersGroupOp(logins[], count, group, leverage)` | Batch change group and/or leverage |
| `UserPasswordCheck(login, password)` | Verify master password of an account |
| `UserPasswordSet(login, password, changeInvestor)` | Change a client password |
| `UsersSnapshot(logins*, count*)` | Get list of all logins accessible to this manager |

### Pumping mode access

| Function | Purpose |
|----------|---------|
| `UsersGet(count*)` | All client records |
| `UserRecordGet(login)` | Single client record by login |
| `UsersSyncStart` | Internal use only — do not call |
| `UsersSyncRead` | Internal use only — do not call |

---

## Online Connections

| Function | Purpose |
|----------|---------|
| `OnlineRequest(count*)` | Get list of currently online clients (`OnlineRecord[]`) |
| `OnlineGet(count*)` | Get list of online clients in pumping |
| `OnlineRecordGet(login)` | Get `OnlineRecord` for a specific login in pumping |

---

## Symbols

Controls the "Market Watch" symbol list. The application **only receives price ticks for symbols added to Market Watch**.

| Function | Purpose |
|----------|---------|
| `SymbolsRefresh()` | Download full symbol list from trading server |
| `SymbolsGetAll(count*)` | Get full configuration of all symbols (`ConSymbol[]`) |
| `SymbolGet(name)` | Get `ConSymbol` for a symbol by name |
| `SymbolInfoGet(name)` | Get brief `SymbolInfo` for a Market Watch symbol |
| `SymbolInfoUpdated(count*)` | Get `SymbolInfo` for all Market Watch symbols |
| `SymbolAdd(name)` | Add symbol to Market Watch (starts receiving ticks) |
| `SymbolHide(name)` | Remove symbol from Market Watch (stops ticks) |
| `SymbolSendTick(tick)` | Inject a quote into a symbol price stream |
| `SymbolChange(symbol, mask)` | Edit symbol settings: spread, execution mode, stop levels, background color (requires 'market watch' permission) |
| `SymbolsGroupsGet(count*)` | Get symbol group descriptions in pumping |

---

## Mail, News and Notifications

> **64-bit DLL limitation:** `MailsRequest`, `MailSend`, `NewsSend`, `NewsGet`, `NewsTopicGet`, `NewsBodyGet` are **missing** in `mtmanapi64.dll`. Use 32-bit DLL for full mail/news support.

| Function | Purpose |
|----------|---------|
| `MailSend(mail)` | Send email via internal mail system |
| `MailsRequest(login, count*)` | Get emails from internal mail system (`MailBoxHeader[]`) |
| `MailLast(header*)` | Get info about the last received email |
| `NewsSend(topic)` | Publish a newsletter to the news stream |
| `NewsGet(count*)` | Get keys of all news items |
| `NewsTotal()` | Get total count of news received by manager interface |
| `NewsTopicGet(index)` | Get `NewsTopic` header by index |
| `NewsBodyRequest(key)` | Request news body from server by key |
| `NewsBodyGet(key)` | Get news body by key in pumping mode |
| `NotificationsSend(ids[], logins[], msg)` | Send push notifications via MetaQuotes ID |

---

## Reports

Daily reports store end-of-day and end-of-month account state snapshots.

| Function | Purpose |
|----------|---------|
| `ReportsRequest(req, count*)` | Get closed positions for custom report generation (`TradeRecord[]`) |
| `DailyReportsRequest(req, count*)` | Get daily reports for a period and client list (`DailyReport[]`) |
| `DailySyncStart` | Internal use only — do not call |
| `DailySyncRead` | Internal use only — do not call |

**Set daily time boundaries correctly (UTC):**
```c
ReportGroupRequest req = {0};
COPY_STR(req.group, "demo");
req.from = (time(NULL) / 86400) * 86400;   // today 00:00:00 UTC
req.to   = req.from + 86400;               // today 24:00:00 UTC
int count = 0;
DailyReport* reps = manager->DailyReportsRequest(&req, &count);
// use reports...
manager->MemFree(reps);
```

---

## Summary Positions

Summary positions represent aggregated client net positions and broker hedge positions per symbol.

| Function | Purpose |
|----------|---------|
| `SummaryGetAll(count*)` | Get summary positions for all symbols (`SymbolSummary[]`) |
| `SummaryGet(symbol)` | Get summary position for a specific symbol |
| `SummaryGetByCount(index)` | Get summary position by array index |
| `SummaryGetByType(type, count*)` | Get summary positions for symbols of a particular type |
| `SummaryCurrency(symbol, currency)` | Set per-symbol calculation currency for summary positions |

---

## Exposure

Client exposure and broker hedged assets:

| Function | Purpose |
|----------|---------|
| `ExposureGet(count*)` | Get all client assets and company hedged assets (`ExposureValue[]`) |
| `ExposureValueGet(names[], count)` | Get exposure for specific asset names |

---

## Protocol Extension

| Function | Purpose |
|----------|---------|
| `ExternalCommand(cmd, data, size)` | Send a custom command to a server-side plugin |

Used for extending the Manager↔Server protocol with custom server plugins that implement `MtSrvExternalCommand`.

---

## Pumping Mode

### Basic pumping (callback)

```c
void WINAPI PumpCallback(int code, int type, void* data, void* param) {
    switch (code) {
        case PUMP_START_PUMPING:
            // Load initial full state
            int n = 0;
            UserRecord* users = manager->UsersGet(&n);
            // ... process and store
            manager->MemFree(users);
            break;

        case PUMP_UPDATE_USERS: {
            // In basic pumping, re-fetch changed data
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
            // Reconnect logic here
            break;
    }
}

manager->PumpingSwitch(PumpCallback);
```

---

## Extended Pumping (PumpingSwitchEx)

Provides fine-grained per-object typed callbacks with transaction type information (add/delete/update).

```c
void __stdcall NotifyCallBack(int code, int type, void* data, void* param) {
    // code  — what changed (PUMP_UPDATE_* constant)
    // type  — TRANS_ADD | TRANS_DELETE | TRANS_UPDATE | TRANS_CHANGE_GRP
    // data  — typed pointer (cast based on code)
    // param — user param passed to PumpingSwitchEx
}

manager->PumpingSwitchEx(NotifyCallBack, myParam);
```

### Transaction types

| Constant | Meaning |
|----------|---------|
| `TRANS_ADD` | Object was added |
| `TRANS_DELETE` | Object was deleted |
| `TRANS_UPDATE` | Object was modified |
| `TRANS_CHANGE_GRP` | Object changed group |

### Data pointer cast by code

| `code` | Cast `data` to |
|--------|--------------|
| `PUMP_UPDATE_USERS` | `UserRecord*` |
| `PUMP_UPDATE_ONLINE` | `int*` (login number) |
| `PUMP_UPDATE_TRADES` | `TradeRecord*` |
| `PUMP_UPDATE_NEWS` | `NewsTopic*` or `NewsTopicNew*` |
| `PUMP_UPDATE_MAIL` | `MailBox*` |
| `PUMP_UPDATE_SYMBOLS` | `ConSymbol*` |
| `PUMP_UPDATE_GROUPS` | `ConGroup*` |
| `PUMP_UPDATE_REQUESTS` | `RequestInfo*` |

---

## Pumping Codes Reference

| Code | What happened | Recommended action |
|------|--------------|-------------------|
| `PUMP_START_PUMPING` | Entered pumping mode | Load full initial state for all categories |
| `PUMP_UPDATE_SYMBOLS` | Symbol config changed | `SymbolsGetAll()` / `SymbolGet()` / `SymbolInfoGet()` |
| `PUMP_UPDATE_GROUPS` | Group config changed | `GroupsGet()` / `GroupRecordGet()` |
| `PUMP_UPDATE_USERS` | Client record changed | `UsersGet()` / `UserRecordGet()` |
| `PUMP_UPDATE_ONLINE` | Client connected/disconnected | `OnlineGet()` / `OnlineRecordGet()` |
| `PUMP_UPDATE_BIDASK` | New bid/ask tick received | `TickInfoLast()` / `SymbolInfoUpdated()` |
| `PUMP_UPDATE_NEWS` | New news topic | Read `NewsTopic*` from data in extended mode |
| `PUMP_UPDATE_NEWS_BODY` | News body available | Read news body |
| `PUMP_UPDATE_NEWS_NEW` | New-format news | Read `NewsTopicNew*` |
| `PUMP_UPDATE_MAIL` | New internal mail | Read `MailBox*` from data |
| `PUMP_UPDATE_TRADES` | Trade added/modified/closed | `TradesGet()` / `TradesGetBy*()` / `TradeRecordGet()` + `SummaryGetAll()` + `ExposureGet()` |
| `PUMP_UPDATE_REQUESTS` | New dealer queue request | `RequestsGet()` / `RequestInfoGet()` |
| `PUMP_UPDATE_PLUGINS` | Plugin config changed | `PluginsGet()` / `PluginParamGet()` |
| `PUMP_UPDATE_ACTIVATION` | SL/TP/Stop-Out triggered | `TradesGet()` → check `TradeRecord::activation` flags |
| `PUMP_UPDATE_MARGINCALL` | Margin call event | `MarginsGet()` → `MarginLevelGet()` for `MARGINLEVEL_STOPOUT` accounts |
| `PUMP_STOP_PUMPING` | Pumping ended (disconnect) | Reconnect, re-login, and restart pumping |

### Activation flags (`TradeRecord::activation`)

| Flag | Meaning |
|------|---------|
| `ACTIVATION_SL` | Stop Loss activated |
| `ACTIVATION_TP` | Take Profit activated |
| `ACTIVATION_PENDING` | Pending order activated |
| `ACTIVATION_SL_ROLLBACK` | Stop Loss activation rolled back |
| `ACTIVATION_TP_ROLLBACK` | Take Profit activation rolled back |
| `ACTIVATION_PENDING_ROLLBACK` | Pending order rollback |
| `ACTIVATION_STOPOUT` | Stop Out triggered |
| `ACTIVATION_STOPOUT_ROLLBACK` | Stop Out rolled back |

After handling a rollback, call `TradeClearRollback(ticket)` to remove the flag.

---

## Margin and Stop-Out Handling

```c
// On PUMP_UPDATE_TRADES: refresh all margin data
int n = 0;
MarginLevel* margins = manager->MarginsGet(&n);
manager->MemFree(margins);

// On PUMP_UPDATE_MARGINCALL: check individual accounts for stop-out
// MarginLevelGet returns RET_ERROR for accounts with no open positions — normal, skip them
MarginLevel level = {0};
int ret = manager->MarginLevelGet(login, &level);
if (ret == RET_OK && level.level == MARGINLEVEL_STOPOUT) {
    // Trigger stop-out process
}

// Optional: monitor margin_free on every tick (PUMP_UPDATE_BIDASK)
// for each tracked account call MarginLevelGet to check current margin_free
```

---

## Profit Calculation

```c
TradeRecord trade = {0};
COPY_STR(trade.symbol, "EURUSD");
trade.login       = 5555;
trade.volume      = 100;       // 1.00 lot
trade.cmd         = OP_BUY;
trade.open_price  = 1.0000;
trade.close_price = 1.2000;

// Fills trade.profit in account currency
manager->TradeCalcProfit(&trade);
printf("Profit: %.2f\n", trade.profit);
```

---

## Structures Reference

### Configuration Structures

| Structure | Purpose |
|-----------|---------|
| `ConAccess` | Firewall IP rule |
| `ConCommon` | System-wide platform configuration |
| `ConTime` | Server time configuration |
| `ConBackup` | Backup settings |
| `ConFeeder` | Data feed configuration |
| `ConGroupSec` | Symbol settings within a client group |
| `ConGroupMargin` | Symbol swap and margin settings for a group |
| `ConGroup` | Full client group configuration |
| `ConHoliday` | Holiday entry |
| `LiveInfoFile` | LiveUpdate file description |
| `ConLiveUpdate` | LiveUpdate component configuration |
| `ConManagerSec` | Dealer routing by symbol group and volume |
| `ConManager` | Manager account data and permissions |
| `ConSession` | Single quoting or trading session |
| `ConSessions` | All quoting/trading sessions for a symbol |
| `ConSymbol` | Full financial instrument configuration |
| `ConSymbolGroup` | Symbol group description |
| `ConGatewayAccount` | STP gateway account |
| `ConGatewayMarkup` | STP gateway price correction rule |
| `ConGatewayRule` | STP gateway request routing rule |
| `ConDataServer` | Data center configuration |
| `ConSync` | History sync configuration |
| `ConPlugin` | Server plugin configuration |
| `ConPluginParam` | Server plugin parameter |

### Trading Structures

| Structure | Purpose |
|-----------|---------|
| `TradeTransInfo` | Trade transaction parameters (for `TradeTransaction`) |
| `RequestInfo` | Client trade request (dealer queue / pumping) |
| `TradeRecord` | Full trade/order record |
| `MarginLevel` | Client margin state |

### User Structures

| Structure | Purpose |
|-----------|---------|
| `UserRecord` | Full client account record |
| `UserInfo` | Brief client record for transfer |
| `OnlineRecord` | Online connection info |
| `BalanceDiff` | Balance check results |
| `GroupCommandInfo` | Group operation results |

### Price Data Structures

| Structure | Purpose |
|-----------|---------|
| `RateInfo` | OHLC bar (open/high/low/close/volume) |
| `TickAPI` | Generic tick description |
| `ChartInfo` | Bar request parameters |
| `TickRecord` | Tick added by data feed or dealer |
| `TickRequest` | Tick request parameters |
| `TickInfo` | Last tick of a symbol |

### Symbol Structures

| Structure | Purpose |
|-----------|---------|
| `SymbolInfo` | Brief Market Watch symbol data (bid/ask/flags) |
| `SymbolSummary` | Client total positions + broker hedge positions |
| `SymbolProperties` | Editable Market Watch symbol settings |
| `ExposureValue` | Client asset and company hedged asset description |

### Mail and News Structures

| Structure | Purpose |
|-----------|---------|
| `MailBoxHeader` | Internal mail header |
| `NewsTopic` | News item description |
| `NewsTopicNew` | News in enhanced format |

### Report Structures

| Structure | Purpose |
|-----------|---------|
| `DailyReport` | Daily account state report |
| `StateReport` | Final trading state for daily report |
| `ReportGroupRequest` | Custom report request parameters |
| `DailyGroupRequest` | Daily report request parameters |
| `GroupState` | Group description for daily report generation |
| `OverNightData` | Swap calculation data |
| `ReportGroupBrief` | Set of accounts in a report |
| `RepGeneratorInfo` | Report DLL description |
| `ReportParams` | Report generation parameters |

### Data Feed Structures

| Structure | Purpose |
|-----------|---------|
| `FeedTick` | Tick from data feed or dealer |
| `FeedData` | Data feed output data |
| `FeedNews` | News in enhanced format from feed |
| `FeedDescription` | Data feed info including DLL details |
| `ServerFeed` | Data feed info (server format) |

### Journal Structures

| Structure | Purpose |
|-----------|---------|
| `LogInfo` | Log entry description |
| `LogRequest` | Log request parameters |
| `ServerLog` | Server log entry |

### Plugin Structures

| Structure | Purpose |
|-----------|---------|
| `PluginInfo` | Plugin description |
| `PluginCfg` | Plugin parameter description |

### Auxiliary Structures

| Structure | Purpose |
|-----------|---------|
| `PerformanceInfo` | Server performance monitoring data |
| `BackupInfo` | Backup metadata for accounts or orders |
| `TradeRestoreResult` | Results of backup restore operation |

---

## Return Codes Reference

Most API functions return `int`. Always check the return value. Use `manager->ErrorDescription(code)` for human-readable text.

### Successful Completion (0–1)

| Constant | Value | Description |
|----------|-------|-------------|
| `RET_OK` | 0 | Successful completion |
| `RET_OK_NONE` | 1 | Success — no data to return |

### Common Errors (2–63)

| Constant | Value | Description |
|----------|-------|-------------|
| `RET_ERROR` | 2 | Generic error |
| `RET_INVALID_DATA` | 3 | Invalid data / parameters |
| `RET_TECH_PROBLEM` | 4 | Technical error on the server |
| `RET_OLD_VERSION` | 5 | Terminal version too old |
| `RET_NO_CONNECT` | 6 | No connection |
| `RET_NOT_ENOUGH_RIGHTS` | 7 | Insufficient permissions |
| `RET_TOO_FREQUENT` | 8 | Too many requests |
| `RET_MALFUNCTION` | 9 | Operation cannot be completed |
| `RET_GENERATE_KEY` | 10 | Key generation required |
| `RET_SECURITY_SESSION` | 11 | Connection uses extended authentication |
| `RET_INVALID_COMPANY` | 15 | Company name doesn't match license or White Label |

### Account State (64–127)

| Constant | Value | Description |
|----------|-------|-------------|
| `RET_ACCOUNT_DISABLED` | 64 | Account is disabled |
| `RET_BAD_ACCOUNT_INFO` | 65 | Invalid account information |
| `RET_PUBLIC_KEY_MISSING` | 66 | No public key found |

### Trade Requests (≥ 128)

| Constant | Value | Description |
|----------|-------|-------------|
| `RET_TRADE_TIMEOUT` | 128 | Request timed out |
| `RET_TRADE_BAD_PRICES` | 129 | Invalid price |
| `RET_TRADE_BAD_STOPS` | 130 | Invalid stop levels |
| `RET_TRADE_BAD_VOLUME` | 131 | Invalid volume |
| `RET_TRADE_MARKET_CLOSED` | 132 | Market is closed |
| `RET_TRADE_DISABLE` | 133 | Trading is disabled |
| `RET_TRADE_NO_MONEY` | 134 | Insufficient funds |
| `RET_TRADE_PRICE_CHANGED` | 135 | Price has changed |
| `RET_TRADE_OFFQUOTES` | 136 | No price (off quotes) |
| `RET_TRADE_BROKER_BUSY` | 137 | Server/dealer is busy |
| `RET_TRADE_REQUOTE` | 138 | Requote response |
| `RET_TRADE_ORDER_LOCKED` | 139 | Order locked — being processed by another dealer |
| `RET_TRADE_LONG_ONLY` | 140 | Only Buy orders allowed |
| `RET_TRADE_TOO_MANY_REQ` | 141 | Too many requests for this login (>16 in queue) |
| `RET_TRADE_ACCEPTED` | 142 | Request accepted and queued |
| `RET_TRADE_PROCESS` | 143 | Request accepted by dealer |
| `RET_TRADE_USER_CANCEL` | 144 | Request cancelled by client |
| `RET_TRADE_MODIFY_DENIED` | 145 | Order cannot be modified — too close to market |
| `RET_TRADE_CONTEXT_BUSY` | 146 | Trade context busy (client terminals only) |
| `RET_TRADE_EXPIRATION_DENIED` | 147 | Expiration time has passed |
| `RET_TRADE_TOO_MANY_ORDERS` | 148 | Too many open orders |
| `RET_TRADE_HEDGE_PROHIBITED` | 149 | Hedging is prohibited in this group |
| `RET_TRADE_PROHIBITED_BY_FIFO` | 150 | Request violates FIFO rule |
