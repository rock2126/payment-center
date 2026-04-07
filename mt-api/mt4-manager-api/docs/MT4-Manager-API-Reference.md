# MT4 Manager API Reference

> Source: [MetaQuotes Support — MT4 Manager API](https://support.metaquotes.net/en/docs/mt4/api/manager_api)  
> Scraped via MCP Chrome DevTools. All sub-pages included.
> Last updated: 2026-04-08

---

## Table of Contents

1. [Overview](#overview)
2. [DLL Library](#dll-library)
3. [Architecture — CManagerInterface States](#architecture--cmanagerinterface-states)
4. [Application Lifecycle](#application-lifecycle)
5. [Exported Functions and Factory](#exported-functions-and-factory)
6. [Common Functions](#common-functions)
7. [Connecting to the Server](#connecting-to-the-server)
8. [Trading Functions — Orders](#trading-functions--orders)
9. [Users](#users)
10. [Online Connections](#online-connections)
11. [Symbols](#symbols)
12. [Dealings (Dealer Mode)](#dealings-dealer-mode)
13. [Pumping Mode](#pumping-mode)
14. [Extended Pumping (PumpingSwitchEx)](#extended-pumping-pumpingswitchex)
15. [Pumping Codes Reference](#pumping-codes-reference)
16. [Margin and Stop-Out Handling](#margin-and-stop-out-handling)
17. [Profit Calculation](#profit-calculation)
18. [Return Codes](#return-codes)
19. [Structures Overview](#structures-overview)
20. [Admin Functions Quick Reference](#admin-functions-quick-reference)

---

## Overview

The MetaTrader 4 Manager API is a library (`mtmanapi.dll` / `mtmanapi64.dll`) that allows external applications to interact with MT4 trading servers. It supports:

- Administrative commands (server management, configuration, backups)
- Direct database access (users, trades, reports)
- Real-time data streaming via Pumping mode
- Automated dealing via Dealer mode
- Symbol/price management

---

## DLL Library

| Item | Details |
|------|---------|
| **32-bit DLL** | `mtmanapi.dll` — **recommended**, full functionality |
| **64-bit DLL** | `mtmanapi64.dll` — "provided as is", **missing mail/news functions**: `MailsRequest`, `MailSend`, `NewsSend`, `NewsGet`, `NewsTopicGet`, `NewsBodyGet` |
| **Header file** | `MT4ManagerAPI.h` — single file describing the entire API (C/C++) |
| **Delphi header** | `ManagerAPI.pas` |
| **Location** | `<MT4AdminInstallDir>\api\` on the Windows server |
| **Distribution** | Bundled with MT4 Administrator terminal; updated via LiveUpdate. **Not available as a separate download.** |
| **Example programs** | `ManagerAPIAdmin`, `ManagerAPISample`, `ManagerAPITrade`, `DelphiSample`, `DelphiPumping` — all in `\api\` dir |

---

## Architecture — CManagerInterface States

`CManagerInterface` operates in exactly **one of three states** at any given time:

| State | Description |
|-------|-------------|
| **Direct connection** | Default mode. Supports admin commands, backups, direct DB access, symbol settings, mail/news (32-bit only). |
| **Pumping** | Data push mode. Server sends real-time updates (trades, users, quotes, etc.) to the client via callback. |
| **Dealing** | Client request processing mode. Application pulls pending trade requests from the server queue and processes them. |

---

## Application Lifecycle

```c
// 1. Load DLL and create interface using the factory helper
CManagerFactory factory("mtmanapi.dll");   // auto-selects 32/64-bit
CManagerInterface* manager = factory.Create(ManAPIVersion);

// 2. Set working directory (used for logs, cache, etc.)
manager->WorkingDirectory("C:\\MyApp\\");

// 3. Connect to server (default port 443)
int res = manager->Connect("192.168.1.1:443");

// 4. Login with manager credentials
res = manager->Login(123, "password");

// 5. Do work...

// 6. Free any data pointers returned by the API
manager->MemFree(dataPtr);

// 7. Clean up
manager->Release();
```

**Important:**
- Always call `MemFree(ptr)` on data pointers returned by the API.
- `ErrorDescription(code)` returns a human-readable string for any return code.
- `MtManVersion()` returns the API library version and build number.

---

## Exported Functions and Factory

The DLL exports two C functions and one interface factory:

| Function / Class | Purpose |
|-----------------|---------|
| `MtManVersion()` | Returns the version and build number of the API library |
| `MtManCreate(version)` | Creates and returns a `CManagerInterface*` instance |
| `CManagerFactory` | C++ helper class in `MT4ManagerAPI.h` that auto-loads the correct DLL (32/64-bit) and wraps the exported functions |

**Usage via factory (recommended):**
```c
#include "MT4ManagerAPI.h"

CManagerFactory factory;
factory.WinsockStartup();
CManagerInterface* manager = factory.Create(ManAPIVersion);
```

---

## Common Functions

Service / utility functions on `CManagerInterface`:

| Function | Purpose |
|----------|---------|
| `QueryInterface` | Returns a pointer to Manager API object interfaces |
| `AddRef` | Increments reference counter on the interface |
| `Release` | Deletes the Manager interface (call when done) |
| `MemFree(ptr)` | Releases memory block returned by API calls |
| `ErrorDescription(code)` | Returns text description for an error code |
| `WorkingDirectory(path)` | Sets working directory for logs/cache |
| `PumpingSwitch(callback/hwnd)` | Switches to basic pumping mode |
| `PumpingSwitchEx(callback, param)` | Switches to extended pumping mode |
| `BytesSent()` | Total bytes sent this session |
| `BytesReceived()` | Total bytes received this session |
| `LogsOut(msg)` | Log a message via Manager API logging |
| `LogsMode(mode)` | Select log operation mode |
| `LicenseCheck(feature)` | Check application license for a feature |

---

## Connecting to the Server

| Function | Purpose |
|----------|---------|
| `Connect(server)` | Establish TCP connection to trading server (`"host:port"`, default port 443) |
| `Disconnect()` | Disconnect from server |
| `IsConnected()` | Check current connection state (returns bool) |
| `Login(login, password)` | Authenticate with manager account |
| `LoginSecured(...)` | RSA key authentication — **obsolete** |
| `KeysSend(...)` | Send RSA public key — **obsolete** |
| `Ping()` | Test/maintain connection (send keepalive) |
| `PasswordChange(password, isInvestor)` | Change manager account password |
| `ManagerRights()` | Get manager permissions (`ConManager` structure) |

---

## Trading Functions — Orders

### Direct (non-pumping) access

| Function | Purpose |
|----------|---------|
| `AdmTradesRequest(groups)` | Request all orders for specified comma-separated groups |
| `AdmTradesDelete(tickets[], count)` | Delete orders by ticket array |
| `AdmTradeRecordModify(trade)` | Modify a trade order record |
| `TradeTransaction(trans, prices, count)` | Conduct trade or balance operations |
| `TradesRequest(login)` | Get all open orders for a client |
| `TradeRecordsRequest(tickets[], count)` | Get specific open/closed orders by tickets |
| `TradesUserHistory(login, from, to)` | Get trade history for a period |

### Pumping mode access

| Function | Purpose |
|----------|---------|
| `TradesGet(count*)` | All open orders (pumping) |
| `TradeRecordGet(ticket)` | Single order by ticket (pumping) |
| `TradesGetBySymbol(symbol, count*)` | Open orders for a symbol (pumping) |
| `TradesGetByLogin(login, group, count*)` | Open orders for a client (pumping) |
| `TradesGetByMarket(count*)` | All open orders sorted by distance from market price (pumping) |
| `TradeClearRollback(ticket)` | Remove rollback activation flags from a triggered order |

### TradeTransaction types

```c
// Example: open a buy position
TradeTransInfo trans = {0};
trans.type    = TT_BR_ORDER_OPEN;
trans.cmd     = OP_BUY;
trans.orderby = clientLogin;
COPY_STR(trans.symbol, "EURUSD");
trans.volume  = 100;  // 0.01 lots
trans.price   = currentAsk;
trans.sl = 0; trans.tp = 0;
manager->TradeTransaction(&trans, NULL, 0);
```

---

## Users

### Admin functions

| Function | Purpose |
|----------|---------|
| `AdmUsersRequest(groups)` | Request client records by comma-separated group names |
| `AdmBalanceCheck(login)` | Check client balance against trading history |
| `AdmBalanceFix(login)` | Correct client balance based on trading history |

### Direct access

| Function | Purpose |
|----------|---------|
| `UsersRequest()` | Get all client records |
| `UserRecordsRequest(logins[], count)` | Get client records by login list |
| `UserRecordNew(user)` | Create a new client record |
| `UserRecordUpdate(user)` | Update an existing client record |
| `UsersGroupOp(logins[], count, group, leverage)` | Batch change group and/or leverage for multiple clients |
| `UserPasswordCheck(login, password)` | Verify master password of an account |
| `UserPasswordSet(login, password, changeInvestor)` | Change a client's password |
| `UsersSnapshot(logins*, count*)` | Get list of all client logins accessible to manager |

### Pumping mode access

| Function | Purpose |
|----------|---------|
| `UsersGet(count*)` | All client records in pumping |
| `UserRecordGet(login)` | Single client record by login in pumping |
| `UsersSyncStart` | Internal use only — do not call |
| `UsersSyncRead` | Internal use only — do not call |

---

## Online Connections

| Function | Purpose |
|----------|---------|
| `OnlineRequest(count*)` | Get list of all currently online clients |
| `OnlineGet(count*)` | Get list of online clients in pumping mode |
| `OnlineRecordGet(login)` | Get record for a specific online client by login in pumping |

---

## Symbols

The symbols API mirrors the "Market Watch" window. The manager controls which symbols have active price feeds.

| Function | Purpose |
|----------|---------|
| `SymbolsRefresh()` | Refresh/download full symbol list from trading server |
| `SymbolsGetAll(count*)` | Get configuration of all symbols |
| `SymbolGet(name)` | Get symbol configuration by name (`ConSymbol`) |
| `SymbolInfoGet(name)` | Get brief `SymbolInfo` for a symbol in Market Watch |
| `SymbolInfoUpdated(count*)` | Get brief info for all symbols currently in Market Watch |
| `SymbolAdd(name)` | Add symbol to Market Watch (starts price feed) |
| `SymbolHide(name)` | Remove symbol from Market Watch (stops price feed) |
| `SymbolSendTick(tick)` | Inject a quote into a symbol's price stream |
| `SymbolChange(symbol, change_mask)` | Edit symbol settings: spread, execution mode, stop levels, background color (requires 'market watch' permission) |
| `SymbolsGroupsGet(count*)` | Get symbol group descriptions in pumping |

> **Note:** The application only receives prices for symbols that are added to Market Watch via `SymbolAdd`.

---

## Dealings (Dealer Mode)

The dealing mode allows an application to act as an automated dealer, processing client trade requests from the server queue.

| Function | Purpose |
|----------|---------|
| `DealerSwitch(callback)` | Switch to dealing mode; server sends `DEAL_*` codes to callback |
| `DealerRequestGet(request*)` | Pull a trade request from the server queue |
| `DealerSend(prices, requote)` | Confirm or requote a trade request |
| `DealerReject(ticket)` | Reject a trade request |
| `DealerReset(ticket)` | Return request to queue for another dealer to process |

### Dealing flow

```c
// Callback receives DEAL_* codes:
// DEAL_START_DEALING   — successfully switched to dealing mode
// DEAL_REQUEST_NEW     — new client request arrived
// DEAL_STOP_DEALING    — dealing mode stopped

void DealerCallback(int code, void* param) {
    if (code == DEAL_REQUEST_NEW) {
        RequestInfo req = {0};
        if (manager->DealerRequestGet(&req) == RET_OK) {
            // Process request...
            // Option 1: Accept at current market price
            manager->DealerSend(prices, FALSE);
            // Option 2: Requote (fill RequestInfo::prices, pass TRUE)
            manager->DealerSend(prices, TRUE);
            // Option 3: Reject
            manager->DealerReject(req.id);
            // Option 4: Pass to another dealer
            manager->DealerReset(req.id);
        }
    }
}
manager->DealerSwitch(DealerCallback);
```

---

## Pumping Mode

In pumping mode the server pushes real-time updates to the client. The client receives notifications via a callback.

### Basic pumping

```c
// Option A: callback function
manager->PumpingSwitch(MyPumpCallback);

// Option B: Windows message (legacy)
manager->PumpingSwitch(hwnd, WM_USER + 100);
```

### Pumping callback

```c
void WINAPI MyPumpCallback(int code, int type, void* data, void* param) {
    switch (code) {
        case PUMP_START_PUMPING:
            // Ready — perform initial data load
            break;
        case PUMP_UPDATE_TRADES:
            // A trade was added/modified/deleted
            // Call TradesGet() / TradeRecordGet() etc.
            break;
        case PUMP_STOP_PUMPING:
            // Pumping stopped (disconnected)
            break;
        // ... handle other codes
    }
}
```

---

## Extended Pumping (PumpingSwitchEx)

Extended pumping provides **typed, per-object callbacks** for fine-grained updates.

```c
void __stdcall NotifyCallBack(int code, int type, void* data, void* param) {
    // code  = PUMP_UPDATE_* constant (what changed)
    // type  = TRANS_ADD | TRANS_DELETE | TRANS_UPDATE | TRANS_CHANGE_GRP
    // data  = typed pointer (see table below)
    // param = user-defined param passed to PumpingSwitchEx
}

manager->PumpingSwitchEx(NotifyCallBack, myParam);
```

### Transaction types (`type` parameter)

| Constant | Value | Meaning |
|----------|-------|---------|
| `TRANS_ADD` | 1 | Object was added |
| `TRANS_DELETE` | 2 | Object was deleted |
| `TRANS_UPDATE` | 3 | Object was updated |
| `TRANS_CHANGE_GRP` | 4 | Object changed group |

### data pointer type per code

| `code` | `data` cast type |
|--------|----------------|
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

| Code | Trigger | Recommended API call |
|------|---------|---------------------|
| `PUMP_START_PUMPING` | Successfully entered pumping mode | Load initial state |
| `PUMP_UPDATE_SYMBOLS` | Symbol configuration changed | `SymbolsGetAll()` / `SymbolGet()` / `SymbolInfoGet()` |
| `PUMP_UPDATE_GROUPS` | Group configuration changed | `GroupsGet()` / `GroupRecordGet()` |
| `PUMP_UPDATE_USERS` | Client record added/changed | `UsersGet()` / `UserRecordGet()` |
| `PUMP_UPDATE_ONLINE` | Client connected/disconnected | `OnlineGet()` / `OnlineRecordGet()` |
| `PUMP_UPDATE_BIDASK` | New bid/ask tick | `TickInfoLast()` / `SymbolInfoUpdated()` |
| `PUMP_UPDATE_NEWS` | New news topic | — (read `NewsTopic*` from data) |
| `PUMP_UPDATE_NEWS_BODY` | News body available | — |
| `PUMP_UPDATE_NEWS_NEW` | New-format news arrived | — |
| `PUMP_UPDATE_MAIL` | New mail message | — (read `MailBox*` from data) |
| `PUMP_UPDATE_TRADES` | Trade added/modified/closed | `TradesGet()` / `TradesGetBy*()` / `TradeRecordGet()` + `SummaryGetAll()` + `ExposureGet()` |
| `PUMP_UPDATE_REQUESTS` | New dealer request | `RequestsGet()` / `RequestInfoGet()` |
| `PUMP_UPDATE_PLUGINS` | Plugin configuration changed | `PluginsGet()` / `PluginParamGet()` |
| `PUMP_UPDATE_ACTIVATION` | SL/TP/Stop Out triggered | Call `TradesGet()`, check `TradeRecord::activation` flags |
| `PUMP_UPDATE_MARGINCALL` | Margin call triggered | `MarginsGet()` / `MarginLevelGet()` on `MARGINLEVEL_STOPOUT` accounts |
| `PUMP_STOP_PUMPING` | Pumping ended (disconnect) | Reconnect and restart |

### Activation flags (`TradeRecord::activation`)

| Flag | Meaning |
|------|---------|
| `ACTIVATION_SL` | Stop Loss activated |
| `ACTIVATION_TP` | Take Profit activated |
| `ACTIVATION_PENDING` | Pending order activated |
| `ACTIVATION_SL_ROLLBACK` | Stop Loss activation rolled back |
| `ACTIVATION_TP_ROLLBACK` | Take Profit activation rolled back |
| `ACTIVATION_PENDING_ROLLBACK` | Pending order activation rolled back |
| `ACTIVATION_STOPOUT` | Stop Out triggered |
| `ACTIVATION_STOPOUT_ROLLBACK` | Stop Out rolled back |

Call `TradeClearRollback(ticket)` to remove rollback flags after handling.

---

## Margin and Stop-Out Handling

```c
// On PUMP_UPDATE_TRADES: refresh all margin levels
MarginsGet();  // get full margin data

// On PUMP_UPDATE_MARGINCALL: check for stop-outs
// MarginLevelGet returns RET_ERROR for accounts with no open positions — ignore those
MarginLevel level = {0};
int ret = manager->MarginLevelGet(login, &level);
if (ret == RET_OK) {
    if (level.level == MARGINLEVEL_STOPOUT) {
        // Handle stop out
    }
}

// Monitor margin_free on every tick (PUMP_UPDATE_BIDASK):
// Call MarginLevelGet for each account to check current margin_free
```

---

## Profit Calculation

Use `TradeCalcProfit` to compute profit/loss for a hypothetical or real trade:

```c
TradeRecord trade = {0};
COPY_STR(trade.symbol, "EURUSD");
trade.login      = 5555;
trade.volume     = 100;     // lotsize * 0.01 = 0.01 lots
trade.cmd        = OP_BUY;
trade.open_price = 1.0000;
trade.close_price= 1.2000;

// Fills in trade.profit
manager->TradeCalcProfit(&trade);
printf("Profit: %.2f\n", trade.profit);
```

---

## Return Codes

Most functions return an `int` error code. Always check it.

| Group | Range | Description |
|-------|-------|-------------|
| `RET_OK` / Successful | 0–1 | Operation completed successfully |
| Common errors | 2–63 | Network, permission, format errors |
| Account State | 64–127 | Errors related to client record operations |
| Trade Requests | ≥128 | Errors when processing trade requests |

Key constants:

| Constant | Meaning |
|----------|---------|
| `RET_OK` | Success (0) |
| `RET_ERROR` | Generic failure |
| `RET_INVALID_DATA` | Invalid parameters |
| `RET_TECH_PROBLEM` | Technical/server problem |
| `RET_NO_CONNECT` | Not connected |
| `RET_TRADE_WRONG_PRICE` | Invalid price |
| `RET_TRADE_BROKER_BUSY` | Dealer busy |

Use `manager->ErrorDescription(code)` to get human-readable error text.

---

## Structures Overview

All MT4 API modules share a common set of structures defined in `MT4ManagerAPI.h`:

| Category | Key Structures |
|----------|---------------|
| **Configuration** | `ConCommon`, `ConAccess`, `ConFeeder`, `ConGroup`, `ConManager`, `ConSymbol`, `ConServer` |
| **Trading** | `TradeRecord`, `TradeTransInfo`, `RequestInfo` |
| **Users** | `UserRecord` |
| **Price data** | `TickInfo`, `RateInfo`, `SymbolInfo` |
| **Online** | `OnlineRecord` |
| **Mail & News** | `MailBox`, `NewsTopic`, `NewsTopicNew` |
| **Reports** | `DailyReport`, `ReportGroupRequest` |
| **Margin** | `MarginLevel`, `MarginInfo` |
| **Plugins** | `PluginInfo`, `PluginParam` |
| **Auxiliary** | `ConHoliday`, `ConTime`, `ConAccess` |

---

## Admin Functions Quick Reference

### Server Management

| Function | Purpose |
|----------|---------|
| `SrvRestart()` | Restart the trading server |
| `SrvChartsSync()` | Synchronize charts on the server |
| `SrvLiveUpdateStart()` | Start server LiveUpdate |
| `SrvFeedsRestart()` | Restart data feeds |
| `ExternalCommand(cmd, data)` | Send external command to server plugin |

### Configuration (requires `ConManager::admin` permission)

| Function | Purpose |
|----------|---------|
| `CfgRequest*(type, count*)` | Request configuration entries |
| `CfgUpdate*(config)` | Update a configuration entry |
| `CfgDelete*(type, index)` | Delete a configuration entry |
| `CfgShift*(type, from, to)` | Reorder configuration entries |

### Database Admin

| Function | Purpose |
|----------|---------|
| `AdmUsersRequest(groups)` | Get client records by group (comma-separated) |
| `AdmTradesRequest(groups)` | Get trade records by group |
| `AdmTradesDelete(tickets[], n)` | Delete trade records by ticket array |
| `AdmTradeRecordModify(trade)` | Directly modify a trade record |
| `AdmBalanceCheck(login)` | Check balance consistency |
| `AdmBalanceFix(login)` | Fix balance based on history |

### Backup

| Function | Purpose |
|----------|---------|
| `BackupInfoUsers(date)` | Get backup info for user records on a date |
| `BackupInfoOrders(date)` | Get backup info for orders on a date |
| `BackupRequestUsers(date, logins)` | Request user records from backup |
| `BackupRequestOrders(date, tickets)` | Request orders from backup |
| `BackupRestoreUsers(users[], n)` | Restore user records from backup |
| `BackupRestoreOrders(trades[], n)` | Restore orders from backup |

> After `BackupRestore*`, call `AdmBalanceFix` to correct restored account balances.

### Reports

| Function | Purpose |
|----------|---------|
| `ReportsRequest(req)` | Request daily/periodic reports |
| `DailyReportsRequest(req)` | Request daily reports |

**Set daily boundary correctly:**
```c
ReportGroupRequest req = {"group_name"};
req.from = (time(NULL) / 86400) * 86400;   // start of today (UTC)
req.to   = req.from + 86400;               // end of today (UTC)
manager->ReportsRequest(&req, &count);
```
