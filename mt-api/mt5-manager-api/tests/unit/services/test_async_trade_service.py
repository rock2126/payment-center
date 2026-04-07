"""AsyncTradeService 单元测试"""
import pytest
from unittest.mock import Mock, patch, MagicMock
from concurrent.futures import ThreadPoolExecutor


class TestAsyncTradeServiceInit:
    """AsyncTradeService 初始化测试"""
    
    def test_init_with_pool_only(self):
        """测试仅使用连接池初始化"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            from services.async_trade_service import AsyncTradeService
            
            mock_pool = Mock()
            mock_pool.stats.return_value = {}
            mock_pool.max_connections = 20
            
            service = AsyncTradeService(mock_pool)
            
            assert service._pool is mock_pool
            assert service.executor is not None
            
            # 清理
            service.shutdown()

    def test_init_with_custom_max_workers(self):
        """测试自定义 max_workers 初始化"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            from services.async_trade_service import AsyncTradeService
            
            mock_pool = Mock()
            mock_pool.stats.return_value = {}
            mock_pool.max_connections = 20
            
            service = AsyncTradeService(mock_pool, max_workers=5)
            
            assert service.executor._max_workers == 5
            
            service.shutdown()

    def test_max_workers_auto_calculation(self):
        """测试 max_workers 自动计算"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            from services.async_trade_service import AsyncTradeService
            
            mock_pool = Mock()
            mock_pool.stats.return_value = {}
            mock_pool.max_connections = 20
            
            # max_workers 应为 min(10, max(2, pool_size // 2))
            # 20 // 2 = 10, min(10, max(2, 10)) = 10
            service = AsyncTradeService(mock_pool)
            
            assert service.executor._max_workers == 10
            
            service.shutdown()

    def test_methods_list(self):
        """测试 METHODS 列表定义"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            from services.async_trade_service import AsyncTradeService
            
            expected_methods = [
                "BatchClosePositions",
                "CopyTrade",
                "BatchSendOrders",
                "BatchDeleteOrders",
            ]
            
            assert AsyncTradeService.METHODS == expected_methods


class TestShutdown:
    """shutdown 方法测试"""
    
    def test_shutdown_cleans_up_executor(self):
        """测试关闭时清理线程池"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            from services.async_trade_service import AsyncTradeService
            
            mock_pool = Mock()
            mock_pool.stats.return_value = {}
            mock_pool.max_connections = 20
            
            service = AsyncTradeService(mock_pool)
            executor = service.executor
            
            service.shutdown()
            
            # 线程池应该已经关闭
            # ThreadPoolExecutor shutdown 后不能提交新任务
            with pytest.raises(RuntimeError):
                executor.submit(lambda: None)


class TestErrorResponses:
    """错误响应测试"""
    
    def test_timeout_error_response_batch_close(self):
        """测试 BatchClosePositions 超时错误响应"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            from services.async_trade_service import AsyncTradeService
            
            mock_pool = Mock()
            mock_pool.stats.return_value = {}
            mock_pool.max_connections = 20
            
            service = AsyncTradeService(mock_pool)
            
            response = service._timeout_error_response("BatchClosePositions", "Timeout")
            assert response is not None
            assert "超时" in response.ret_msg
            
            service.shutdown()

    def test_timeout_error_response_copy_trade(self):
        """测试 CopyTrade 超时错误响应"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            from services.async_trade_service import AsyncTradeService
            
            mock_pool = Mock()
            mock_pool.stats.return_value = {}
            mock_pool.max_connections = 20
            
            service = AsyncTradeService(mock_pool)
            
            response = service._timeout_error_response("CopyTrade", "Timeout")
            assert response is not None
            assert "超时" in response.ret_msg
            
            service.shutdown()

    def test_timeout_error_response_batch_send_orders(self):
        """测试 BatchSendOrders 超时错误响应"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            from services.async_trade_service import AsyncTradeService
            
            mock_pool = Mock()
            mock_pool.stats.return_value = {}
            mock_pool.max_connections = 20
            
            service = AsyncTradeService(mock_pool)
            
            response = service._timeout_error_response("BatchSendOrders", "Timeout")
            assert response is not None
            assert "超时" in response.ret_msg
            
            service.shutdown()

    def test_timeout_error_response_batch_delete_orders(self):
        """测试 BatchDeleteOrders 超时错误响应"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            from services.async_trade_service import AsyncTradeService
            
            mock_pool = Mock()
            mock_pool.stats.return_value = {}
            mock_pool.max_connections = 20
            
            service = AsyncTradeService(mock_pool)
            
            response = service._timeout_error_response("BatchDeleteOrders", "Timeout")
            assert response is not None
            assert "超时" in response.ret_msg
            
            service.shutdown()


class TestConstants:
    """常量测试"""
    
    def test_default_timeout(self):
        """测试默认超时常量"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            from services.async_trade_service import AsyncTradeService
            
            assert AsyncTradeService.DEFAULT_TIMEOUT > 0

    def test_max_retries(self):
        """测试最大重试次数常量"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            from services.async_trade_service import AsyncTradeService
            
            assert AsyncTradeService.MAX_RETRIES >= 0

    def test_retry_delay(self):
        """测试重试延迟常量"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            from services.async_trade_service import AsyncTradeService
            
            assert AsyncTradeService.RETRY_DELAY >= 0


class TestBatchClosePositions:
    """BatchClosePositions 方法测试"""
    
    def test_batch_close_empty_positions(self):
        """测试批量平仓 - 空持仓列表返回参数错误"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            with patch('services.async_trade_service.get_current_timestamp', return_value=1704067200):
                from services.async_trade_service import AsyncTradeService
                from mt5_utils import ERROR_INVALID_PARAM
                
                mock_pool = Mock()
                mock_pool.stats.return_value = {}
                mock_pool.max_connections = 20
                
                # 创建正确的 context manager mock
                mock_conn = MagicMock()
                mock_context = MagicMock()
                mock_context.__enter__ = Mock(return_value=mock_conn)
                mock_context.__exit__ = Mock(return_value=False)
                mock_pool.get_connection.return_value = mock_context
                
                service = AsyncTradeService(mock_pool)
                
                class EmptyRequest:
                    positions = []
                    reason = "test"
                
                response = service.BatchClosePositions(EmptyRequest(), Mock())
                
                # 空列表返回参数错误
                assert response.ret_code == ERROR_INVALID_PARAM
                assert "positions" in response.ret_msg.lower() or "为空" in response.ret_msg
                
                service.shutdown()


class TestBatchSendOrders:
    """BatchSendOrders 方法测试"""
    
    def test_batch_send_empty_orders(self):
        """测试批量下单 - 空订单列表返回参数错误"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            with patch('services.async_trade_service.get_current_timestamp', return_value=1704067200):
                from services.async_trade_service import AsyncTradeService
                from mt5_utils import ERROR_INVALID_PARAM
                
                mock_pool = Mock()
                mock_pool.stats.return_value = {}
                mock_pool.max_connections = 20
                
                # 创建正确的 context manager mock
                mock_conn = MagicMock()
                mock_context = MagicMock()
                mock_context.__enter__ = Mock(return_value=mock_conn)
                mock_context.__exit__ = Mock(return_value=False)
                mock_pool.get_connection.return_value = mock_context
                
                service = AsyncTradeService(mock_pool)
                
                class EmptyRequest:
                    orders = []
                
                response = service.BatchSendOrders(EmptyRequest(), Mock())
                
                # 空列表返回参数错误
                assert response.ret_code == ERROR_INVALID_PARAM
                assert "orders" in response.ret_msg.lower() or "为空" in response.ret_msg
                
                service.shutdown()


class TestBatchDeleteOrders:
    """BatchDeleteOrders 方法测试"""
    
    def test_batch_delete_empty_orders(self):
        """测试批量删除订单 - 空订单列表返回参数错误"""
        with patch('services.async_trade_service.MT5ConnectionPool'):
            with patch('services.async_trade_service.get_current_timestamp', return_value=1704067200):
                from services.async_trade_service import AsyncTradeService
                from mt5_utils import ERROR_INVALID_PARAM
                
                mock_pool = Mock()
                mock_pool.stats.return_value = {}
                mock_pool.max_connections = 20
                
                # 创建正确的 context manager mock
                mock_conn = MagicMock()
                mock_context = MagicMock()
                mock_context.__enter__ = Mock(return_value=mock_conn)
                mock_context.__exit__ = Mock(return_value=False)
                mock_pool.get_connection.return_value = mock_context
                
                service = AsyncTradeService(mock_pool)
                
                class EmptyRequest:
                    order_ids = []
                    login = 12345
                
                response = service.BatchDeleteOrders(EmptyRequest(), Mock())
                
                # 空列表返回参数错误
                assert response.ret_code == ERROR_INVALID_PARAM
                assert "order_ids" in response.ret_msg.lower() or "为空" in response.ret_msg
                
                service.shutdown()
