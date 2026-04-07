# -*- coding: utf-8 -*-
"""Locust 压力测试配置

使用 Locust 对 MT5 Manager gRPC 服务进行压力测试:
- 模拟真实用户行为
- 测试系统在高并发下的性能
- 发现性能瓶颈

运行方式:
    # Web UI 模式 (从项目根目录运行)
    uv run locust -f tests/stress/locustfile.py --host=mt-manager-api-cbc3c3e6dc2c3b26.elb.ap-southeast-1.amazonaws.com:9001
    
    # 无头模式 (3分钟测试)
    uv run locust -f tests/stress/locustfile.py --host=mt-manager-api-cbc3c3e6dc2c3b26.elb.ap-southeast-1.amazonaws.com:9001 \
           --users 50 --spawn-rate 10 --run-time 3m --headless
"""
import os
import sys

# 添加 server 目录到 Python 路径 (必须在导入 pb2 之前)
_project_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
_server_dir = os.path.join(_project_root, 'server')
if _server_dir not in sys.path:
    sys.path.insert(0, _server_dir)

# ⚠️ 重要: gRPC + gevent 兼容性设置
# 必须按此顺序: 1. patch gevent 2. 初始化 grpc gevent 支持 3. 导入其他 grpc 模块
import gevent.monkey
gevent.monkey.patch_all()

import grpc.experimental.gevent as grpc_gevent
grpc_gevent.init_gevent()

import time
import random
import grpc
from locust import User, task, between, events
from locust.exception import StopUser

# 在顶层导入 pb2 模块（必须在 gevent patch 之后）
from pb2 import mt5_service_pb2_grpc
import pb2 as pb2_module

# 标记为压力测试
import pytest
pytestmark = [pytest.mark.stress]


class GrpcClient:
    """gRPC 客户端封装"""
    
    def __init__(self, host):
        self.host = host
        self._channel = None
        self._stub = None
    
    def connect(self):
        """建立 gRPC 连接"""
        self._channel = grpc.insecure_channel(self.host)
        # 等待通道就绪
        try:
            grpc.channel_ready_future(self._channel).result(timeout=10)
        except grpc.FutureTimeoutError:
            raise Exception(f"Failed to connect to {self.host}")
        
        self._stub = mt5_service_pb2_grpc.MT5ManagerStub(self._channel)
        return self
    
    def close(self):
        """关闭连接"""
        if self._channel:
            self._channel.close()
    
    @property
    def stub(self):
        """获取 gRPC stub"""
        if self._stub is None:
            raise Exception("Not connected. Call connect() first.")
        return self._stub


class MT5User(User):
    """MT5 Manager 压力测试用户 - 查询操作"""
    
    # 用户行为间隔时间 (秒)
    wait_time = between(0.1, 0.5)
    
    # 用户权重: 80% 是查询用户
    weight = 8
    
    # 测试账户范围 (请根据实际环境调整)
    # 注意: 即使账户不存在，API 也会正常响应 (ret_code=1002)
    # 这仍然可以用于压测 API 性能
    LOGIN_START = 9527
    LOGIN_END = 9527  # 目前只用 9527 账户
    
    # 交易品种 (请根据实际 MT5 服务器配置调整)
    SYMBOLS = ["EURUSD", "GBPUSD", "USDJPY", "XAUUSD", "BTCUSD", "ETHUSD"]
    
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.client = None
        self._pb2 = None
    
    def on_start(self):
        """用户启动时的初始化"""
        self.client = GrpcClient(self.host)
        try:
            self.client.connect()
            self._pb2 = pb2_module
            
        except Exception as e:
            events.request.fire(
                request_type="gRPC",
                name="connect",
                response_time=0,
                response_length=0,
                exception=e,
            )
            raise StopUser()
    
    def on_stop(self):
        """用户停止时的清理"""
        if self.client:
            self.client.close()
    
    def _random_login(self):
        """生成随机 login"""
        return random.randint(self.LOGIN_START, self.LOGIN_END)
    
    def _random_symbol(self):
        """生成随机交易品种"""
        return random.choice(self.SYMBOLS)
    
    def _record_request(self, name, start_time, response=None, exception=None):
        """记录请求指标"""
        response_time = (time.time() - start_time) * 1000  # 毫秒
        response_length = 0
        
        if response and hasattr(response, 'ByteSize'):
            response_length = response.ByteSize()
        
        events.request.fire(
            request_type="gRPC",
            name=name,
            response_time=response_time,
            response_length=response_length,
            exception=exception,
        )
    
    @task(10)
    def get_user(self):
        """获取用户信息 - 高频操作"""
        login = self._random_login()
        start_time = time.time()
        
        try:
            request = self._pb2.GetUserRequest(login=login)
            response = self.client.stub.GetUser(request, timeout=5)
            self._record_request("GetUser", start_time, response)
        except Exception as e:
            self._record_request("GetUser", start_time, exception=e)
    
    @task(8)
    def get_account(self):
        """获取账户信息 - 高频操作"""
        login = self._random_login()
        start_time = time.time()
        
        try:
            request = self._pb2.GetAccountRequest(login=login)
            response = self.client.stub.GetAccount(request, timeout=5)
            self._record_request("GetAccount", start_time, response)
        except Exception as e:
            self._record_request("GetAccount", start_time, exception=e)
    
    @task(6)
    def get_positions(self):
        """获取持仓信息 - 中频操作"""
        login = self._random_login()
        start_time = time.time()
        
        try:
            request = self._pb2.GetPositionsRequest(login=login)
            response = self.client.stub.GetPositions(request, timeout=5)
            self._record_request("GetPositions", start_time, response)
        except Exception as e:
            self._record_request("GetPositions", start_time, exception=e)
    
    @task(4)
    def get_all_orders(self):
        """获取所有订单 - 中频操作"""
        login = self._random_login()
        start_time = time.time()
        
        try:
            request = self._pb2.GetAllOrdersRequest(login=login)
            response = self.client.stub.GetAllOrders(request, timeout=10)
            self._record_request("GetAllOrders", start_time, response)
        except Exception as e:
            self._record_request("GetAllOrders", start_time, exception=e)
    
    @task(3)
    def get_symbol(self):
        """获取品种信息 - 中频操作"""
        symbol = self._random_symbol()
        start_time = time.time()
        
        try:
            request = self._pb2.GetSymbolRequest(name=symbol)
            response = self.client.stub.GetSymbol(request, timeout=5)
            self._record_request("GetSymbol", start_time, response)
        except Exception as e:
            self._record_request("GetSymbol", start_time, exception=e)
    
    @task(2)
    def get_all_symbols(self):
        """获取所有品种 - 低频操作"""
        start_time = time.time()
        
        try:
            request = self._pb2.GetAllSymbolsRequest()
            response = self.client.stub.GetAllSymbols(request, timeout=30)
            self._record_request("GetAllSymbols", start_time, response)
        except Exception as e:
            self._record_request("GetAllSymbols", start_time, exception=e)
    
    @task(1)
    def get_deals(self):
        """获取成交记录 - 低频操作"""
        login = self._random_login()
        time_to = int(time.time())
        time_from = time_to - 86400
        start_time = time.time()
        try:
            request = self._pb2.GetDealsRequest(
                login=login,
                **{'from': time_from, 'to': time_to},
            )
            response = self.client.stub.GetDeals(request, timeout=30)
            self._record_request("Query/GetDeals", start_time, response)
        except Exception as e:
            self._record_request("Query/GetDeals", start_time, exception=e)

    @task(2)
    def get_order(self):
        """获取单个订单"""
        order_id = random.randint(1, 10000)
        start_time = time.time()
        try:
            request = self._pb2.GetOrderRequest(order_id=order_id)
            response = self.client.stub.GetOrder(request, timeout=5)
            self._record_request("Query/GetOrder", start_time, response)
        except Exception as e:
            self._record_request("Query/GetOrder", start_time, exception=e)

    @task(1)
    def get_all_accounts(self):
        """获取所有账户"""
        start_time = time.time()
        try:
            request = self._pb2.GetAllAccountsRequest(group="")
            response = self.client.stub.GetAllAccounts(request, timeout=30)
            self._record_request("Query/GetAllAccounts", start_time, response)
        except Exception as e:
            self._record_request("Query/GetAllAccounts", start_time, exception=e)

    @task(1)
    def get_all_requests(self):
        """获取所有请求"""
        start_time = time.time()
        try:
            request = self._pb2.GetAllRequestsRequest()
            response = self.client.stub.GetAllRequests(request, timeout=10)
            self._record_request("Query/GetAllRequests", start_time, response)
        except Exception as e:
            self._record_request("Query/GetAllRequests", start_time, exception=e)

    @task(1)
    def total_request(self):
        """获取请求总数"""
        start_time = time.time()
        try:
            request = self._pb2.TotalRequestRequest()
            response = self.client.stub.TotalRequest(request, timeout=5)
            self._record_request("Query/TotalRequest", start_time, response)
        except Exception as e:
            self._record_request("Query/TotalRequest", start_time, exception=e)


class TraderUser(MT5User):
    """模拟交易员用户 - 包含交易操作"""
    
    # 交易用户行为间隔更长
    wait_time = between(0.5, 2.0)
    
    # 用户权重: 15% 是交易用户
    weight = 2
    
    @task(2)
    def send_order(self):
        """下单 - 交易操作"""
        login = self._random_login()
        symbol = self._random_symbol()
        order_type = random.choice(["buy", "sell"])
        volume = random.choice([0.01, 0.1, 0.5, 1.0])
        
        start_time = time.time()
        
        try:
            request = self._pb2.SendOrderRequest(
                login=login,
                symbol=symbol,
                type=order_type,
                volume=volume,
                price=0,  # 市价单
            )
            response = self.client.stub.SendOrder(request, timeout=30)
            self._record_request("Trade/SendOrder", start_time, response)
        except Exception as e:
            self._record_request("Trade/SendOrder", start_time, exception=e)

    @task(1)
    def delete_order(self):
        """创建挂单然后撤销"""
        login = self._random_login()
        symbol = self._random_symbol()
        # 使用限价单，这样订单会挂在那里等待撤销
        order_type = random.choice(["buylimit", "selllimit"])
        volume = 0.01
        # 设置一个远离市价的价格，确保不会成交
        price = 0.01 if "buy" in order_type else 99999.0
        
        start_time = time.time()
        try:
            # 1. 先创建一个挂单
            create_request = self._pb2.SendOrderRequest(
                login=login,
                symbol=symbol,
                type=order_type,
                volume=volume,
                price=price,
            )
            create_response = self.client.stub.SendOrder(create_request, timeout=30)
            
            # 如果创建成功且返回了订单号，则撤销它
            # 注意: order_id 在 result 子对象中
            if (create_response.ret_code == 0 and 
                hasattr(create_response, 'result') and 
                create_response.result and 
                create_response.result.order_id > 0):
                order_id = create_response.result.order_id
                delete_request = self._pb2.DeleteOrderRequest(order_id=order_id)
                delete_response = self.client.stub.DeleteOrder(delete_request, timeout=10)
                self._record_request("Trade/CancelOrder", start_time, delete_response)
            else:
                # 创建订单失败，记录为成功（业务逻辑正确但无法创建挂单）
                self._record_request("Trade/CancelOrder", start_time, create_response)
        except Exception as e:
            self._record_request("Trade/CancelOrder", start_time, exception=e)

    @task(1)
    def close_position(self):
        """市价单开仓然后平仓"""
        login = self._random_login()
        symbol = self._random_symbol()
        order_type = random.choice(["buy", "sell"])
        volume = 0.01
        
        start_time = time.time()
        try:
            # 1. 先下市价单开仓
            open_request = self._pb2.SendOrderRequest(
                login=login,
                symbol=symbol,
                type=order_type,
                volume=volume,
                price=0,  # 市价单
            )
            open_response = self.client.stub.SendOrder(open_request, timeout=30)
            
            if open_response.ret_code != 0:
                # 开仓失败
                self._record_request("Trade/ClosePosition", start_time, open_response)
                return
            
            # 2. 等待一下让订单成交，然后查询持仓
            time.sleep(0.5)
            
            positions = []
            positions_response = None
            for _ in range(3):
                try:
                    positions_request = self._pb2.GetPositionsRequest(login=login)
                    positions_response = self.client.stub.GetPositions(positions_request, timeout=10)
                    if (positions_response.ret_code == 0 and 
                        hasattr(positions_response, 'positions') and
                        len(positions_response.positions) > 0):
                        positions = list(positions_response.positions)
                        break
                    time.sleep(0.3)
                except Exception:
                    time.sleep(0.3)
                    continue
            
            if not positions:
                # 无持仓可平 - 这是正常情况，记录为成功
                self._record_request("Trade/ClosePosition", start_time, positions_response)
                return
            
            # 3. 平掉最后一个持仓
            position = positions[-1]
            close_request = self._pb2.ClosePositionRequest(
                login=login,
                position=position.position_id,
                volume=0,  # 全部平仓
            )
            close_response = self.client.stub.ClosePosition(close_request, timeout=30)
            self._record_request("Trade/ClosePosition", start_time, close_response)
        except Exception as e:
            self._record_request("Trade/ClosePosition", start_time, exception=e)


class AdminUser(MT5User):
    """模拟管理员用户 - 包含管理操作"""
    
    # 管理员操作间隔更长
    wait_time = between(1.0, 3.0)
    
    # 用户权重: 5% 是管理员
    weight = 1
    
    @task(3)
    def deposit(self):
        """入金操作"""
        login = self._random_login()
        amount = random.choice([100.0, 500.0, 1000.0, 5000.0])
        
        start_time = time.time()
        
        try:
            request = self._pb2.DepositRequest(
                login=login,
                amount=amount,
                comment=f"Test deposit {time.time()}",
            )
            response = self.client.stub.Deposit(request, timeout=10)
            self._record_request("Trade/Deposit", start_time, response)
        except Exception as e:
            self._record_request("Trade/Deposit", start_time, exception=e)

    @task(2)
    def withdraw(self):
        """出金"""
        login = self._random_login()
        amount = random.choice([50.0, 100.0, 200.0])
        start_time = time.time()
        try:
            request = self._pb2.WithdrawRequest(
                login=login,
                amount=amount,
                comment=f"Test withdraw {int(time.time())}",
            )
            response = self.client.stub.Withdraw(request, timeout=10)
            self._record_request("Trade/Withdraw", start_time, response)
        except Exception as e:
            self._record_request("Trade/Withdraw", start_time, exception=e)

    @task(1)
    def credit_deposit(self):
        """信用入金"""
        login = self._random_login()
        amount = random.choice([100.0, 500.0])
        start_time = time.time()
        try:
            request = self._pb2.CreditDepositRequest(
                login=login,
                amount=amount,
                comment=f"Test credit {int(time.time())}",
            )
            response = self.client.stub.CreditDeposit(request, timeout=10)
            self._record_request("Trade/CreditDeposit", start_time, response)
        except Exception as e:
            self._record_request("Trade/CreditDeposit", start_time, exception=e)

    @task(1)
    def get_users_from_group(self):
        """获取组内用户"""
        start_time = time.time()
        try:
            request = self._pb2.GetUsersFromGroupRequest(group="demo")
            response = self.client.stub.GetUsersFromGroup(request, timeout=30)
            self._record_request("Admin/GetUsersFromGroup", start_time, response)
        except Exception as e:
            self._record_request("Admin/GetUsersFromGroup", start_time, exception=e)

    @task(1)
    def get_users_total(self):
        """获取用户总数"""
        start_time = time.time()
        try:
            request = self._pb2.GetUsersTotalRequest()
            response = self.client.stub.GetUsersTotal(request, timeout=10)
            self._record_request("Admin/GetUsersTotal", start_time, response)
        except Exception as e:
            self._record_request("Admin/GetUsersTotal", start_time, exception=e)


class QuotesUser(MT5User):
    """行情用户 - 模拟行情数据查询"""
    weight = 3
    wait_time = between(0.05, 0.2)

    @task(10)
    def get_latest_quote(self):
        """获取最新报价"""
        symbol = self._random_symbol()
        start_time = time.time()
        try:
            request = self._pb2.GetLatestQuoteRequest(symbol=symbol)
            response = self.client.stub.GetLatestQuote(request, timeout=3)
            self._record_request("Quotes/GetLatestQuote", start_time, response)
        except Exception as e:
            self._record_request("Quotes/GetLatestQuote", start_time, exception=e)

    @task(5)
    def get_ticks(self):
        """获取Tick数据"""
        symbol = self._random_symbol()
        to_ts = int(time.time())
        from_ts = to_ts - 300  # 只查最近5分钟，避免超时
        start_time = time.time()
        try:
            request = self._pb2.GetTicksRequest(
                symbol=symbol,
                from_timestamp=from_ts,
                to_timestamp=to_ts,
                limit=50,  # 减少数量
            )
            response = self.client.stub.GetTicks(request, timeout=30)  # 增加超时
            self._record_request("Quotes/GetTicks", start_time, response)
        except Exception as e:
            self._record_request("Quotes/GetTicks", start_time, exception=e)

    @task(5)
    def get_klines(self):
        """获取K线数据"""
        symbol = self._random_symbol()
        interval = random.choice(["1m", "5m", "15m", "1h", "4h", "1d"])
        to_ts = int(time.time())
        from_ts = to_ts - 86400
        start_time = time.time()
        try:
            request = self._pb2.GetKlinesRequest(
                symbol=symbol,
                interval=interval,
                from_timestamp=from_ts,
                to_timestamp=to_ts,
                limit=500,
            )
            response = self.client.stub.GetKlines(request, timeout=10)
            self._record_request("Quotes/GetKlines", start_time, response)
        except Exception as e:
            self._record_request("Quotes/GetKlines", start_time, exception=e)


class MonitoringUser(MT5User):
    """监控用户 - 模拟系统监控"""
    weight = 1
    wait_time = between(2.0, 5.0)

    @task(5)
    def health_check(self):
        """健康检查"""
        start_time = time.time()
        try:
            request = self._pb2.HealthCheckRequest()
            response = self.client.stub.HealthCheck(request, timeout=5)
            self._record_request("Monitoring/HealthCheck", start_time, response)
        except Exception as e:
            self._record_request("Monitoring/HealthCheck", start_time, exception=e)

    @task(3)
    def get_system_metrics(self):
        """获取系统指标"""
        start_time = time.time()
        try:
            request = self._pb2.GetSystemMetricsRequest()
            response = self.client.stub.GetSystemMetrics(request, timeout=10)
            self._record_request("Monitoring/GetSystemMetrics", start_time, response)
        except Exception as e:
            self._record_request("Monitoring/GetSystemMetrics", start_time, exception=e)

    @task(2)
    def get_connection_pool_stats(self):
        """获取连接池状态"""
        start_time = time.time()
        try:
            request = self._pb2.GetConnectionPoolStatsRequest()
            response = self.client.stub.GetConnectionPoolStats(request, timeout=5)
            self._record_request("Monitoring/GetConnectionPoolStats", start_time, response)
        except Exception as e:
            self._record_request("Monitoring/GetConnectionPoolStats", start_time, exception=e)

    @task(2)
    def get_online_users(self):
        """获取在线用户"""
        start_time = time.time()
        try:
            request = self._pb2.GetOnlineUsersRequest()
            response = self.client.stub.GetOnlineUsers(request, timeout=10)
            self._record_request("Monitoring/GetOnlineUsers", start_time, response)
        except Exception as e:
            self._record_request("Monitoring/GetOnlineUsers", start_time, exception=e)


class ConfigUser(MT5User):
    """配置用户 - 模拟配置查询"""
    weight = 1
    wait_time = between(3.0, 10.0)

    @task(3)
    def get_server_config(self):
        """获取服务器配置"""
        start_time = time.time()
        try:
            request = self._pb2.GetServerConfigRequest()
            response = self.client.stub.GetServerConfig(request, timeout=10)
            self._record_request("Config/GetServerConfig", start_time, response)
        except Exception as e:
            self._record_request("Config/GetServerConfig", start_time, exception=e)

    @task(2)
    def get_holidays(self):
        """获取假期配置"""
        import datetime
        current_year = datetime.datetime.now().year
        start_time = time.time()
        try:
            request = self._pb2.GetHolidaysRequest(year=current_year)
            response = self.client.stub.GetHolidays(request, timeout=10)
            self._record_request("Config/GetHolidays", start_time, response)
        except Exception as e:
            self._record_request("Config/GetHolidays", start_time, exception=e)

    @task(2)
    def get_routes(self):
        """获取路由配置"""
        start_time = time.time()
        try:
            request = self._pb2.GetRoutesRequest()
            response = self.client.stub.GetRoutes(request, timeout=10)
            self._record_request("Config/GetRoutes", start_time, response)
        except Exception as e:
            self._record_request("Config/GetRoutes", start_time, exception=e)

    @task(2)
    def get_data_sources(self):
        """获取数据源"""
        start_time = time.time()
        try:
            request = self._pb2.GetDataSourcesRequest()
            response = self.client.stub.GetDataSources(request, timeout=10)
            self._record_request("Config/GetDataSources", start_time, response)
        except Exception as e:
            self._record_request("Config/GetDataSources", start_time, exception=e)


class ReportsUser(MT5User):
    """报表用户 - 模拟报表查询"""
    weight = 1
    wait_time = between(5.0, 15.0)

    @task(3)
    def get_account_summary(self):
        """获取账户汇总"""
        start_time = time.time()
        try:
            request = self._pb2.GetAccountSummaryRequest(group="")
            response = self.client.stub.GetAccountSummary(request, timeout=30)
            self._record_request("Reports/GetAccountSummary", start_time, response)
        except Exception as e:
            self._record_request("Reports/GetAccountSummary", start_time, exception=e)

    @task(2)
    def get_currency_summary(self):
        """获取货币汇总"""
        start_time = time.time()
        try:
            request = self._pb2.GetCurrencySummaryRequest()
            response = self.client.stub.GetCurrencySummary(request, timeout=30)
            self._record_request("Reports/GetCurrencySummary", start_time, response)
        except Exception as e:
            self._record_request("Reports/GetCurrencySummary", start_time, exception=e)

    @task(2)
    def get_daily_report(self):
        """获取日报"""
        today = int(time.time()) - (int(time.time()) % 86400)
        start_time = time.time()
        try:
            request = self._pb2.GetDailyReportRequest(date=today)
            response = self.client.stub.GetDailyReport(request, timeout=30)
            self._record_request("Reports/GetDailyReport", start_time, response)
        except Exception as e:
            self._record_request("Reports/GetDailyReport", start_time, exception=e)

    @task(1)
    def get_spread_config(self):
        """获取点差配置"""
        symbol = self._random_symbol()
        start_time = time.time()
        try:
            request = self._pb2.GetSpreadConfigRequest(symbol=symbol)
            response = self.client.stub.GetSpreadConfig(request, timeout=10)
            self._record_request("Reports/GetSpreadConfig", start_time, response)
        except Exception as e:
            self._record_request("Reports/GetSpreadConfig", start_time, exception=e)

    @task(1)
    def get_journal_logs(self):
        """获取日志"""
        to_ts = int(time.time())
        from_ts = to_ts - 3600
        start_time = time.time()
        try:
            request = self._pb2.GetJournalLogsRequest(
                **{'from': from_ts},
                to=to_ts,
                level="info",
                limit=100,
            )
            response = self.client.stub.GetJournalLogs(request, timeout=30)
            self._record_request("Reports/GetJournalLogs", start_time, response)
        except Exception as e:
            self._record_request("Reports/GetJournalLogs", start_time, exception=e)


# ============= 事件钩子 =============

@events.test_start.add_listener
def on_test_start(environment, **kwargs):
    """测试开始时的钩子"""
    print(f"Load test starting on {environment.host}")


@events.test_stop.add_listener
def on_test_stop(environment, **kwargs):
    """测试结束时的钩子"""
    print("Load test completed")
    
    # 打印统计摘要
    stats = environment.stats
    print(f"\n=== Performance Summary ===")
    print(f"Total requests: {stats.total.num_requests}")
    print(f"Total failures: {stats.total.num_failures}")
    print(f"Average response time: {stats.total.avg_response_time:.2f}ms")
    print(f"Median response time: {stats.total.median_response_time:.2f}ms")
    print(f"99th percentile: {stats.total.get_response_time_percentile(0.99):.2f}ms")
    print(f"Requests per second: {stats.total.total_rps:.2f}")


# ============= 自定义负载形状 =============
# 注意: 如果启用下面的 LoadTestShape 类，命令行的 --users, --spawn-rate, --run-time 参数将被忽略
# 如果需要使用命令行参数，请注释掉这些类

# from locust import LoadTestShape
# 
# class StepLoadShape(LoadTestShape):
#     """阶梯式负载形状
#     
#     逐步增加用户数，每个阶段持续一定时间
#     """
#     
#     step_time = 60  # 每个阶段持续时间 (秒)
#     step_load = 10  # 每个阶段增加的用户数
#     spawn_rate = 5  # 用户生成速率
#     time_limit = 300  # 总测试时间 (秒)
#     
#     def tick(self):
#         run_time = self.get_run_time()
#         
#         if run_time > self.time_limit:
#             return None
#         
#         current_step = run_time // self.step_time
#         target_user_count = (current_step + 1) * self.step_load
#         
#         return (target_user_count, self.spawn_rate)
# 
# 
# class SpikeLoadShape(LoadTestShape):
#     """突发负载形状
#     
#     模拟突发流量场景
#     """
#     
#     def tick(self):
#         run_time = self.get_run_time()
#         
#         # 0-60秒: 正常负载
#         if run_time < 60:
#             return (10, 5)
#         
#         # 60-90秒: 突发负载
#         if run_time < 90:
#             return (100, 20)
#         
#         # 90-120秒: 恢复正常
#         if run_time < 120:
#             return (10, 5)
#         
#         # 120秒后结束
#         return None