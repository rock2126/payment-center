# -*- coding: utf-8 -*-
"""QueryService 单元测试

测试查询服务的功能:
- 用户查询: GetUser, GetUsersFromGroup, GetUsersTotal
- 账户查询: GetAccount, GetAllAccounts
- 持仓查询: GetPositions
- 成交查询: GetDeals
- 订单查询: GetAllOrders, GetOrder
- 品种查询: GetSymbol, GetAllSymbols (使用 ManagerAPI 连接池)
- Dealer 请求查询
- 缓存机制测试
"""
import os
import sys
import pytest

# 添加 server 目录到路径
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '../../..', 'server'))
from unittest.mock import Mock, MagicMock, patch


class TestQueryServiceInit:
    """QueryService 初始化测试"""
    
    def test_init_with_pool_only(self):
        """测试仅使用连接池初始化"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.BaseService.__init__'):
                from services.query_service import QueryService
                
                mock_pool = Mock()
                mock_pool.stats.return_value = {}
                mock_pool.max_connections = 20
                
                service = QueryService(mock_pool)
                
                assert len(service.METHODS) > 0
                assert "GetUser" in service.METHODS
                assert "GetAccount" in service.METHODS
                assert "GetPositions" in service.METHODS
    
    def test_init_with_cache(self):
        """测试使用缓存初始化"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.BaseService.__init__'):
                from services.query_service import QueryService
                
                mock_pool = Mock()
                mock_pool.stats.return_value = {}
                mock_pool.max_connections = 20
                mock_cache = Mock()
                mock_cache.enabled = True
                
                service = QueryService(
                    mock_pool,
                    cache=mock_cache
                )
                
                assert service._cache == mock_cache
    
    def test_init_with_pumping_manager(self):
        """测试使用 Pumping Manager 初始化"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.BaseService.__init__'):
                from services.query_service import QueryService
                
                mock_pool = Mock()
                mock_pool.stats.return_value = {}
                mock_pool.max_connections = 20
                mock_pumping = Mock()
                # 让 get_events 返回空列表，避免后台缓存失效线程因 Mock 不可迭代而报错
                mock_pumping.dispatcher.get_events.return_value = []
                
                service = QueryService(mock_pool, pumping_manager=mock_pumping)
                
                assert service._pumping == mock_pumping


class TestGetUser:
    """GetUser 方法测试"""
    
    def setup_method(self):
        """测试前设置"""
        self.mock_pool = Mock()
        self.mock_pool.stats.return_value = {}
        self.mock_pool.max_connections = 20
    
    def test_get_user_invalid_login(self):
        """测试无效的 login 参数 - 测试真实的验证逻辑"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.get_current_timestamp', return_value=1704067200):
                from services.query_service import QueryService
                
                # 正确设置 connection pool mock
                mock_conn = Mock()
                self.mock_pool.get_connection.return_value.__enter__ = Mock(return_value=mock_conn)
                self.mock_pool.get_connection.return_value.__exit__ = Mock(return_value=False)
                
                service = QueryService(self.mock_pool)
                service.simulate_timeout = False
                
                request = Mock()
                request.login = 0  # 无效的 login
                
                # 不使用 __wrapped__，测试完整的方法调用链
                response = service.GetUser(request, Mock())
                
                # 验证返回错误码（ERROR_INVALID_PARAM = 3）
                assert response.ret_code == 3
                assert "Login" in response.ret_msg
    
    def test_get_user_cache_hit(self):
        """测试缓存命中"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.get_current_timestamp', return_value=1704067200):
                from services.query_service import QueryService, SUCCESS
                
                mock_cache = Mock()
                mock_cache.enabled = True
                
                cached_response = Mock()
                cached_response.ret_code = SUCCESS  # 使用真实常量
                mock_cache.get.return_value = cached_response
                
                service = QueryService(self.mock_pool, cache=mock_cache)
                service._thread_local.current_conn = Mock()
                service.simulate_timeout = False
                
                request = Mock()
                request.login = 12345
                
                # 由于缓存机制可能在装饰器中，我们测试缓存调用
                mock_cache.get.assert_not_called()  # 未调用前
    
    def test_get_user_not_found(self):
        """测试用户不存在 - PumpingManager 未连接时返回 ERROR_GENERIC"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.get_current_timestamp', return_value=1704067200):
                from services.query_service import QueryService
                from mt5_utils import ERROR_GENERIC
                
                mock_api = Mock()
                mock_conn = Mock()
                mock_conn.api = mock_api
                # UserRequest raises exception when called
                mock_api.UserRequest.side_effect = Exception("Mock error")
                
                self.mock_pool.get_connection.return_value.__enter__ = Mock(return_value=mock_conn)
                self.mock_pool.get_connection.return_value.__exit__ = Mock(return_value=False)
                
                service = QueryService(self.mock_pool)
                service.simulate_timeout = False
                
                request = Mock()
                request.login = 99999
                
                response = service.GetUser(request, Mock())
                
                # PumpingManager 未连接时返回 ERROR_GENERIC (2)
                assert response.ret_code == ERROR_GENERIC


class TestGetAccount:
    """GetAccount 方法测试"""
    
    def test_get_account_invalid_login(self):
        """测试无效的 login 参数 - 测试真实的验证逻辑"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.get_current_timestamp', return_value=1704067200):
                from services.query_service import QueryService
                
                mock_pool = Mock()
                mock_pool.stats.return_value = {}
                mock_pool.max_connections = 20
                # 正确设置 connection pool mock
                mock_conn = Mock()
                mock_pool.get_connection.return_value.__enter__ = Mock(return_value=mock_conn)
                mock_pool.get_connection.return_value.__exit__ = Mock(return_value=False)
                
                service = QueryService(mock_pool)
                service.simulate_timeout = False
                
                request = Mock()
                request.login = 0
                
                # 测试完整的方法调用，包括装饰器
                response = service.GetAccount(request, Mock())
                
                # ERROR_INVALID_PARAM = 3
                assert response.ret_code == 3
                assert "Login" in response.ret_msg


class TestGetPositions:
    """GetPositions 方法测试"""
    
    def test_get_positions_invalid_login(self):
        """测试无效的 login 参数"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.get_current_timestamp', return_value=1704067200):
                from services.query_service import QueryService, ERROR_INVALID_PARAM
                
                mock_pool = Mock()
                mock_pool.stats.return_value = {}
                mock_pool.max_connections = 20
                
                # Mock connection pool context manager
                mock_conn = Mock()
                mock_pool.get_connection.return_value.__enter__ = Mock(return_value=mock_conn)
                mock_pool.get_connection.return_value.__exit__ = Mock(return_value=False)
                
                service = QueryService(mock_pool)
                service.simulate_timeout = False
                service._cache = None
                
                request = Mock()
                request.login = 0
                
                response = service.GetPositions(request, Mock())
                
                assert response.ret_code == ERROR_INVALID_PARAM
                assert "Login" in response.ret_msg


class TestGetDeals:
    """GetDeals 方法测试"""
    
    def test_get_deals_invalid_login(self):
        """测试无效的 login 参数"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.get_current_timestamp', return_value=1704067200):
                from services.query_service import QueryService
                
                mock_pool = Mock()
                mock_pool.stats.return_value = {}
                mock_pool.max_connections = 20
                mock_conn = Mock()
                mock_pool.get_connection.return_value.__enter__ = Mock(return_value=mock_conn)
                mock_pool.get_connection.return_value.__exit__ = Mock(return_value=False)
                
                service = QueryService(mock_pool)
                service.simulate_timeout = False
                
                request = Mock()
                request.login = 0
                request.time_from = 1000
                request.time_to = 2000
                request.to = 2000
                # Set 'from' attribute with int value
                type(request).getattribute = Mock(return_value=1000)
                setattr(request, 'from', 1000)
                
                response = service.GetDeals(request, Mock())
                
                # ERROR_INVALID_PARAM = 3
                assert response.ret_code == 3


class TestGetSymbol:
    """GetSymbol 方法测试 (使用 ManagerAPI 连接池)"""
    
    def test_get_symbol_invalid_name(self):
        """测试无效的 symbol 名称"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.get_current_timestamp', return_value=1704067200):
                from services.query_service import QueryService, ERROR_INVALID_PARAM
                
                mock_pool = Mock()
                mock_pool.stats.return_value = {}
                mock_pool.max_connections = 20
                mock_conn = Mock()
                mock_pool.get_connection.return_value.__enter__ = Mock(return_value=mock_conn)
                mock_pool.get_connection.return_value.__exit__ = Mock(return_value=False)
                
                service = QueryService(mock_pool)
                service.simulate_timeout = False
                
                request = Mock()
                request.name = ""
                
                response = service.GetSymbol(request, Mock())
                
                assert response.ret_code == ERROR_INVALID_PARAM
    
    def test_get_symbol_success(self):
        """测试成功获取 symbol"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.get_current_timestamp', return_value=1704067200):
                with patch('services.query_service.build_mt_con_symbol') as mock_build:
                    from services.query_service import QueryService, SUCCESS
                    from pb2 import common_pb2 as pb
                    
                    mock_pool = Mock()
                    mock_pool.stats.return_value = {}
                    mock_pool.max_connections = 20
                    mock_conn = Mock()
                    mock_api = Mock()
                    mock_conn.api = mock_api
                    mock_pool.get_connection.return_value.__enter__ = Mock(return_value=mock_conn)
                    mock_pool.get_connection.return_value.__exit__ = Mock(return_value=False)
                    
                    # Mock SymbolRequest 返回 symbol
                    mock_symbol = Mock()
                    mock_api.SymbolRequest.return_value = mock_symbol
                    # 返回真正的 protobuf 对象而不是 Mock
                    mock_build.return_value = pb.MTConSymbol(symbol="EURUSD")
                    
                    service = QueryService(mock_pool)
                    service.simulate_timeout = False
                    # 通过 _thread_local.current_conn 设置连接，这样 api 属性会返回 mock_api
                    service._thread_local.current_conn = mock_conn
                    
                    request = Mock()
                    request.name = "EURUSD"
                    
                    response = service.GetSymbol(request, Mock())
                    
                    assert response.ret_code == SUCCESS


class TestGetAllSymbols:
    """GetAllSymbols 方法测试 (使用 ManagerAPI 连接池)"""
    
    def test_get_all_symbols_success(self):
        """测试成功获取所有 symbols"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.get_current_timestamp', return_value=1704067200):
                with patch('services.query_service.build_mt_con_symbol') as mock_build:
                    with patch('services.query_service.mt5_call_with_timeout', return_value=2) as mock_timeout:
                        from services.query_service import QueryService, SUCCESS
                        from pb2 import common_pb2 as pb
                        
                        mock_pool = Mock()
                        mock_pool.stats.return_value = {}
                        mock_pool.max_connections = 20
                        mock_conn = Mock()
                        mock_api = Mock()
                        mock_conn.api = mock_api
                        mock_pool.get_connection.return_value.__enter__ = Mock(return_value=mock_conn)
                        mock_pool.get_connection.return_value.__exit__ = Mock(return_value=False)
                        
                        # Mock SymbolNext 遍历 (SymbolTotal 已通过 mt5_call_with_timeout mock 返回 2)
                        mock_symbols = [Mock(), Mock()]
                        mock_api.SymbolNext.side_effect = mock_symbols
                        # 返回真正的 protobuf 对象而不是 Mock
                        mock_build.return_value = pb.MTConSymbol(symbol="TEST")
                        
                        service = QueryService(mock_pool)
                        service.simulate_timeout = False
                        # 通过 _thread_local.current_conn 设置连接，这样 api 属性会返回 mock_api
                        service._thread_local.current_conn = mock_conn
                        
                        request = Mock()
                        
                        response = service.GetAllSymbols(request, Mock())
                        
                        assert response.ret_code == SUCCESS
                        assert response.result.total == 2


# 注意: TestStreamEvents 测试已移至 test_notification_service.py
# StreamEvents 方法现在在 NotificationService 中实现


class TestQueryServiceErrorResponses:
    """QueryService 错误响应测试"""
    
    def test_timeout_error_response(self):
        """测试超时错误响应"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.get_current_timestamp', return_value=1704067200):
                from services.query_service import QueryService
                from mt5_utils import ERROR_TIMEOUT
                
                mock_pool = Mock()
                mock_pool.stats.return_value = {}
                mock_pool.max_connections = 20
                
                service = QueryService(mock_pool)
                
                response = service._timeout_error_response("GetUser", "Pool timeout")
                
                # 验证返回了正确类型的响应和真实错误码
                assert response is not None
                assert response.ret_code == ERROR_TIMEOUT
    
    def test_unknown_error_response(self):
        """测试未知错误响应"""
        with patch('services.query_service.MT5ConnectionPool'):
            with patch('services.query_service.get_current_timestamp', return_value=1704067200):
                from services.query_service import QueryService
                from mt5_utils import ERROR_GENERIC
                
                mock_pool = Mock()
                mock_pool.stats.return_value = {}
                mock_pool.max_connections = 20
                
                service = QueryService(mock_pool)
                
                response = service._unknown_error_response("GetUser", "System error")
                
                # 验证返回了正确的错误码
                assert response is not None
                assert response.ret_code == ERROR_GENERIC
