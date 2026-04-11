# -*- coding: utf-8 -*-
"""MT5 Manager gRPC E2E pytest 测试

使用 pytest 运行的端到端测试，测试所有 gRPC API 接口。
"""
import os
import sys
import time
import pytest
from google.protobuf.json_format import MessageToDict

# 添加 pb2 路径
_server_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(__file__))), 'server')
_pb2_dir = os.path.join(_server_dir, 'pb2')
if _server_dir not in sys.path:
    sys.path.insert(0, _server_dir)
if _pb2_dir not in sys.path:
    sys.path.insert(0, _pb2_dir)

from pb2 import admin_pb2
from pb2 import trade_pb2
from pb2 import query_pb2
from pb2 import quotes_pb2
from pb2 import common_pb2
from pb2 import mt5_service_pb2_grpc as rpc

# 标记所有测试需要 MT5 服务
pytestmark = [
    pytest.mark.e2e,
    pytest.mark.requires_mt5,
    pytest.mark.timeout(60)
]


# ========== Fixtures ==========

@pytest.fixture(scope="module")
def test_login():
    """测试账户 login"""
    return int(os.environ.get("TEST_LOGIN", "1000"))


@pytest.fixture(scope="module")
def test_group():
    """测试账户组 - MT5 服务器上的组名"""
    return os.environ.get("TEST_GROUP", "demo\\TEST\\COPY\\DEV\\USD")


@pytest.fixture(scope="module")
def test_symbol():
    """测试交易品种"""
    return os.environ.get("TEST_SYMBOL", "EURUSD")


# ========== 只读 API 测试 (Read-only) ==========

class TestUserAPI:
    """User API 测试"""
    
    def test_get_user(self, grpc_stub, test_login):
        """测试获取用户"""
        request = admin_pb2.GetUserRequest(login=test_login)
        response = grpc_stub.GetUser(request, timeout=10)
        
        assert response is not None
        result = MessageToDict(response, preserving_proto_field_name=True)
        # 检查返回结构
        assert "ret_code" in result or "result" in result
    
    def test_get_users_from_group(self, grpc_stub, test_group):
        """测试获取组内用户列表"""
        request = admin_pb2.GetUsersFromGroupRequest(group=test_group)
        response = grpc_stub.GetUsersFromGroup(request, timeout=10)
        
        assert response is not None
    
    def test_get_users_total(self, grpc_stub):
        """测试获取用户总数"""
        request = admin_pb2.GetUsersTotalRequest()
        response = grpc_stub.GetUsersTotal(request, timeout=10)
        
        assert response is not None
        result = MessageToDict(response, preserving_proto_field_name=True)
        assert "result" in result or "ret_code" in result


class TestAccountAPI:
    """Account API 测试"""
    
    def test_get_account(self, grpc_stub, test_login):
        """测试获取账户信息"""
        request = query_pb2.GetAccountRequest(login=test_login, force_request=False)
        response = grpc_stub.GetAccount(request, timeout=10)
        
        assert response is not None
    
    def test_get_all_accounts(self, grpc_stub, test_group):
        """测试获取所有账户"""
        request = query_pb2.GetAllAccountsRequest(group=test_group, filter="All")
        response = grpc_stub.GetAllAccounts(request, timeout=10)
        
        assert response is not None


class TestPositionAPI:
    """Position API 测试"""
    
    def test_get_positions(self, grpc_stub, test_login):
        """测试获取持仓列表"""
        request = query_pb2.GetPositionsRequest(login=test_login)
        response = grpc_stub.GetPositions(request, timeout=10)
        
        assert response is not None
    
    def test_get_all_positions(self, grpc_stub):
        """测试获取所有持仓"""
        request = query_pb2.GetPositionsRequest(login=0)  # 0 = 所有用户
        response = grpc_stub.GetPositions(request, timeout=10)
        
        assert response is not None


class TestDealAPI:
    """Deal API 测试"""
    
    def test_get_deals(self, grpc_stub, test_login):
        """测试获取成交记录"""
        to_time = int(time.time() * 1000)
        from_time = to_time - 86400000  # 24小时前
        
        request = query_pb2.GetDealsRequest(login=test_login)
        setattr(request, 'from', from_time)
        request.to = to_time
        response = grpc_stub.GetDeals(request, timeout=10)
        
        assert response is not None


class TestOrderAPI:
    """Order API 测试"""
    
    def test_get_all_orders(self, grpc_stub, test_login):
        """测试获取所有订单"""
        request = query_pb2.GetAllOrdersRequest()
        request.login = test_login
        setattr(request, 'from', 0)
        request.to = 0
        request.type = "Opened"
        response = grpc_stub.GetAllOrders(request, timeout=10)
        
        assert response is not None
    
    def test_get_order(self, grpc_stub, test_login, test_symbol):
        """测试获取单个订单 - 先创建挂单再获取"""
        import time as time_module
        
        # 1. 获取当前报价，用于创建限价单
        current_bid = 0.0
        
        # 尝试方法1: GetLatestQuote
        try:
            quote_request = quotes_pb2.GetLatestQuoteRequest(symbol=test_symbol)
            quote_response = grpc_stub.GetLatestQuote(quote_request, timeout=10)
            quote_result = MessageToDict(quote_response, preserving_proto_field_name=True)
            current_bid = quote_result.get("quote", {}).get("bid", 0) or quote_result.get("result", {}).get("bid", 0)
        except Exception:
            pass
        
        # 尝试方法2: GetTicks (最近的tick)
        if not current_bid:
            try:
                to_time = int(time_module.time() * 1000)
                from_time = to_time - 3600000  # 1小时前
                ticks_request = quotes_pb2.GetTicksRequest(
                    symbol=test_symbol,
                    from_timestamp=from_time,
                    to_timestamp=to_time,
                    limit=1
                )
                ticks_response = grpc_stub.GetTicks(ticks_request, timeout=10)
                ticks_result = MessageToDict(ticks_response, preserving_proto_field_name=True)
                ticks = ticks_result.get("result", {}).get("ticks", [])
                if ticks:
                    current_bid = ticks[-1].get("bid", 0)
            except Exception:
                pass
        
        # 方法3: 使用默认值 (EURUSD 通常在 1.0-1.2 之间)
        if not current_bid:
            if test_symbol == "EURUSD":
                current_bid = 1.05
            else:
                current_bid = 1.0  # 通用默认值
        
        # 价格设置为当前价的95%，确保不会成交
        limit_price = round(current_bid * 0.95, 5)
        
        # 2. 创建限价单（不会成交的挂单）
        order_request = trade_pb2.SendOrderRequest(
            login=test_login,
            symbol=test_symbol,
            volume=0.01,
            type="buyLimit",  # 限价买入单
            price=limit_price,
            sl=0.0,
            tp=0.0,
            comment="E2E test pending order"
        )
        order_response = grpc_stub.SendOrder(order_request, timeout=30)
        order_result = MessageToDict(order_response, preserving_proto_field_name=True)
        
        # 获取新创建的订单ID
        new_order_id = order_result.get("result", {}).get("order", 0)
        if not new_order_id:
            # 尝试从已有挂单列表中获取
            request = query_pb2.GetAllOrdersRequest()
            request.login = test_login
            setattr(request, 'from', 0)
            request.to = 0
            request.type = "Opened"
            orders_response = grpc_stub.GetAllOrders(request, timeout=10)
            
            result = MessageToDict(orders_response, preserving_proto_field_name=True)
            data = result.get("result", {}).get("data", [])
            
            if data:
                new_order_id = int(data[0].get("order", 0))
        
        if not new_order_id:
            pytest.skip("无法创建或获取挂单")
        
        # 3. 测试获取单个订单
        get_request = query_pb2.GetOrderRequest(order_id=int(new_order_id))
        response = grpc_stub.GetOrder(get_request, timeout=10)
        assert response is not None
        
        # 4. 清理：取消挂单
        try:
            cancel_request = trade_pb2.CancelOrderRequest(order_id=int(new_order_id))
            grpc_stub.CancelOrder(cancel_request, timeout=10)
        except Exception:
            pass  # 忽略取消失败
    
    def test_get_history_orders(self, grpc_stub, test_login):
        """测试获取历史订单"""
        to_time = int(time.time() * 1000)
        from_time = to_time - 7 * 86400000  # 7天前
        
        request = query_pb2.GetAllOrdersRequest()
        request.login = test_login
        setattr(request, 'from', from_time)
        request.to = to_time
        request.type = "History"
        response = grpc_stub.GetAllOrders(request, timeout=10)
        
        assert response is not None


class TestSymbolAPI:
    """Symbol API 测试 (使用 QueryService)"""
    
    def test_get_all_symbols(self, grpc_stub):
        """测试获取所有品种配置"""
        request = query_pb2.GetAllSymbolsRequest()
        response = grpc_stub.GetAllSymbols(request, timeout=30)
        
        assert response is not None
        result = MessageToDict(response, preserving_proto_field_name=True)
        # 应该返回品种列表
        assert "result" in result or "ret_code" in result
    
    def test_get_symbol(self, grpc_stub, test_symbol):
        """测试获取单个品种配置"""
        request = query_pb2.GetSymbolRequest(name=test_symbol)
        response = grpc_stub.GetSymbol(request, timeout=10)
        
        assert response is not None


class TestQuotesAPI:
    """Quotes API 测试"""
    
    def test_get_ticks(self, grpc_stub, test_symbol):
        """测试获取报价数据"""
        to_time = int(time.time() * 1000)
        from_time = to_time - 3600000  # 1小时前
        
        # 使用正确的字段名: from_timestamp, to_timestamp
        request = quotes_pb2.GetTicksRequest(
            symbol=test_symbol,
            from_timestamp=from_time,
            to_timestamp=to_time,
            raw=False
        )
        response = grpc_stub.GetTicks(request, timeout=10)
        
        assert response is not None


class TestDealerAPI:
    """Dealer API 测试"""
    
    def test_get_all_requests(self, grpc_stub):
        """测试获取所有交易请求"""
        request = query_pb2.GetAllRequestsRequest()
        response = grpc_stub.GetAllRequests(request, timeout=10)
        
        assert response is not None
    
    def test_get_request(self, grpc_stub, test_login, test_symbol):
        """测试获取单个交易请求
        
        交易请求是临时的，在交易执行期间才存在。我们尝试：
        1. 先检查是否有现存请求
        2. 如果没有，发送一个订单并立即检查请求队列
        """
        import threading
        import time as time_module
        
        # 1. 先检查是否有现存请求
        all_req = query_pb2.GetAllRequestsRequest()
        all_response = grpc_stub.GetAllRequests(all_req, timeout=10)
        
        result = MessageToDict(all_response, preserving_proto_field_name=True)
        data = result.get("result", {}).get("data", [])
        
        if data:
            request_id = int(data[0].get("id", 0))
            if request_id:
                request = query_pb2.GetRequestRequest(id=request_id)
                response = grpc_stub.GetRequest(request, timeout=10)
                assert response is not None
                return
        
        # 2. 没有现存请求，尝试发送订单并快速捕获请求
        captured_request_id = None
        stop_event = threading.Event()
        
        def poll_requests():
            nonlocal captured_request_id
            for _ in range(50):  # 最多轮询 50 次，约 0.5 秒
                if stop_event.is_set():
                    break
                try:
                    poll_req = query_pb2.GetAllRequestsRequest()
                    poll_response = grpc_stub.GetAllRequests(poll_req, timeout=5)
                    poll_result = MessageToDict(poll_response, preserving_proto_field_name=True)
                    poll_data = poll_result.get("result", {}).get("data", [])
                    if poll_data:
                        captured_request_id = int(poll_data[0].get("id", 0))
                        if captured_request_id:
                            break
                except Exception:
                    pass
                time_module.sleep(0.01)
        
        # 启动轮询线程
        poll_thread = threading.Thread(target=poll_requests)
        poll_thread.start()
        
        # 发送订单
        try:
            order_request = trade_pb2.SendOrderRequest(
                login=test_login,
                symbol=test_symbol,
                volume=0.01,
                type="BUY",
                price=0.0,
                sl=0.0,
                tp=0.0,
                comment="E2E request capture test"
            )
            grpc_stub.SendOrder(order_request, timeout=30)
        except Exception:
            pass
        
        stop_event.set()
        poll_thread.join(timeout=2)
        
        if captured_request_id:
            request = query_pb2.GetRequestRequest(id=captured_request_id)
            response = grpc_stub.GetRequest(request, timeout=10)
            assert response is not None
        else:
            # 交易请求处理太快无法捕获，这是正常情况
            pytest.skip("交易请求处理太快，无法捕获（正常情况）")
    
    def test_total_request(self, grpc_stub):
        """测试获取请求总数"""
        request = query_pb2.TotalRequestRequest()
        response = grpc_stub.TotalRequest(request, timeout=10)
        
        assert response is not None
    
    def test_request_first(self, grpc_stub):
        """测试获取队列中第一个请求"""
        request = trade_pb2.RequestFirstRequest()
        response = grpc_stub.RequestFirst(request, timeout=10)
        
        assert response is not None


# ========== 写操作测试 (默认启用，设置 RUN_WRITE_TESTS=false 禁用) ==========

@pytest.mark.skipif(
    os.environ.get("RUN_WRITE_TESTS", "true").lower() == "false",
    reason="写操作测试已禁用，设置 RUN_WRITE_TESTS=true 启用"
)
class TestWriteOperations:
    """写操作测试 - 谨慎使用"""
    
    # ========== User 写操作 ==========
    def test_add_user(self, grpc_stub, test_group):
        """测试添加用户"""
        new_login = int(time.time())
        request = admin_pb2.AddUserRequest(
            login=new_login,
            group=test_group,
            balance=10000.0,
            name="Test User",
            email="test@example.com",
            first_name="Test",
            last_name="User",
            leverage=100,
            master_password="Test123!",
            investor_password="Test123!"
        )
        response = grpc_stub.AddUser(request, timeout=10)
        assert response is not None
    
    def test_update_user(self, grpc_stub, test_login):
        """测试更新用户"""
        request = admin_pb2.UpdateUserRequest(
            login=test_login,
            first_name="Updated",
            last_name="Name",
            email="updated@example.com",
            leverage=200
        )
        response = grpc_stub.UpdateUser(request, timeout=10)
        assert response is not None
    
    # ========== Balance 写操作 ==========
    def test_deposit(self, grpc_stub, test_login):
        """测试入金"""
        request = trade_pb2.DepositRequest(
            login=test_login,
            amount=100.0,
            currency="USD",
            comment="E2E test deposit"
        )
        response = grpc_stub.Deposit(request, timeout=10)
        assert response is not None
    
    def test_withdraw(self, grpc_stub, test_login):
        """测试出金"""
        request = trade_pb2.WithdrawRequest(
            login=test_login,
            amount=50.0,
            currency="USD",
            comment="E2E test withdraw"
        )
        response = grpc_stub.Withdraw(request, timeout=10)
        assert response is not None
    
    def test_credit_deposit(self, grpc_stub, test_login):
        """测试信用入金"""
        request = trade_pb2.CreditDepositRequest(
            login=test_login,
            amount=500.0,
            comment="E2E credit deposit test"
        )
        response = grpc_stub.CreditDeposit(request, timeout=10)
        assert response is not None
    
    def test_credit_withdraw(self, grpc_stub, test_login):
        """测试信用出金"""
        request = trade_pb2.CreditWithdrawRequest(
            login=test_login,
            amount=200.0,
            comment="E2E credit withdraw test"
        )
        response = grpc_stub.CreditWithdraw(request, timeout=10)
        assert response is not None
    
    # ========== Order 写操作 ==========
    def test_send_order(self, grpc_stub, test_login, test_symbol):
        """测试发送订单"""
        request = trade_pb2.SendOrderRequest(
            login=test_login,
            symbol=test_symbol,
            volume=0.01,
            type="BUY",
            price=0.0,  # 市价单
            sl=0.0,
            tp=0.0,
            comment="E2E test order"
        )
        response = grpc_stub.SendOrder(request, timeout=30)
        assert response is not None
    
    # ========== Symbol 写操作 ==========
    def test_create_or_update_symbol(self, grpc_stub):
        """测试创建或更新品种配置"""
        request = admin_pb2.CreateOrUpdateSymbolRequest(
            symbol=common_pb2.MTConSymbol(
                symbol="TESTUSD",
                description="Test Symbol",
                currency_base="USD",
                currency_profit="USD",
                currency_margin="USD",
                digits=5,
                point=0.00001,
                contract_size=100000.0,
                volume_min=0.01,
                volume_max=100.0,
                volume_step=0.01,
                spread=10,
            )
        )
        response = grpc_stub.CreateOrUpdateSymbol(request, timeout=10)
        assert response is not None
    
    def test_delete_symbol(self, grpc_stub):
        """测试删除品种配置"""
        request = admin_pb2.DeleteSymbolRequest(symbol="TESTUSD")
        response = grpc_stub.DeleteSymbol(request, timeout=10)
        assert response is not None
    
    # ========== Dealer 写操作 ==========
    def test_request_send(self, grpc_stub, test_login, test_symbol):
        """测试发送交易请求"""
        request = trade_pb2.RequestSendRequest(
            request=common_pb2.DealerRequest(
                login=test_login,
                symbol=test_symbol,
                type="BUY",
                volume=0.01,
                price=0.0,
                sl=0.0,
                tp=0.0,
                comment="E2E dealer request test"
            )
        )
        response = grpc_stub.RequestSend(request, timeout=30)
        assert response is not None
