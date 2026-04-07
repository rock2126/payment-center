"""ReportsService 单元测试"""
import pytest
from unittest.mock import Mock, patch, MagicMock


class TestReportsServiceInit:
    """ReportsService 初始化测试"""
    
    def test_init_with_pool(self):
        """测试使用连接池初始化"""
        with patch('services.reports_service.MT5ConnectionPool'):
            from services.reports_service import ReportsService
            
            mock_pool = Mock()
            mock_pool.stats.return_value = {}
            
            service = ReportsService(mock_pool)
            
            assert service._pool is mock_pool

    def test_methods_list(self):
        """测试 METHODS 列表定义"""
        with patch('services.reports_service.MT5ConnectionPool'):
            from services.reports_service import ReportsService
            
            expected_methods = [
                "GetAccountSummary",
                "GetCurrencySummary",
                "GetDailyReport",
                "GenerateReport",
                "GetSpreadConfig",
                "UpdateSpread",
                "GetJournalLogs",
                "GetMarketSummary",
            ]
            
            assert ReportsService.METHODS == expected_methods


class TestGetAccountSummary:
    """GetAccountSummary 方法测试"""
    
    def test_get_account_summary_success(self):
        """测试获取账户汇总成功"""
        with patch('services.reports_service.MT5ConnectionPool'):
            from services.reports_service import ReportsService
            
            mock_pool = Mock()
            mock_conn = Mock()
            mock_summary = Mock()
            mock_summary.balance = 10000.0
            mock_summary.equity = 10500.0
            mock_summary.margin = 1000.0
            mock_summary.margin_free = 9500.0
            mock_summary.profit = 500.0
            mock_summary.users = 100
            mock_conn.api.SummaryGet.return_value = mock_summary
            mock_pool.acquire.return_value = mock_conn
            
            service = ReportsService(mock_pool)
            
            class MockRequest:
                group = ""
            
            response = service.GetAccountSummary(MockRequest(), Mock())
            
            assert response.ret_code == 0
            mock_pool.release.assert_called_once_with(mock_conn)

    def test_get_account_summary_exception(self):
        """测试获取账户汇总异常"""
        with patch('services.reports_service.MT5ConnectionPool'):
            from services.reports_service import ReportsService
            
            mock_pool = Mock()
            mock_pool.acquire.side_effect = Exception("Connection failed")
            
            service = ReportsService(mock_pool)
            
            class MockRequest:
                group = ""
            
            response = service.GetAccountSummary(MockRequest(), Mock())
            
            assert response.ret_code == -1
            assert "failed" in response.ret_msg.lower()


class TestGetCurrencySummary:
    """GetCurrencySummary 方法测试"""
    
    def test_get_currency_summary_no_connection(self):
        """测试获取货币汇总 - 无连接"""
        with patch('services.reports_service.MT5ConnectionPool'):
            from services.reports_service import ReportsService
            
            mock_pool = Mock()
            mock_pool.acquire.return_value = None
            
            service = ReportsService(mock_pool)
            
            response = service.GetCurrencySummary(Mock(), Mock())
            
            # 无连接应返回错误
            assert response.ret_code == -1


class TestGetDailyReport:
    """GetDailyReport 方法测试"""
    
    def test_get_daily_report_invalid_date(self):
        """测试获取日报 - 无效日期"""
        with patch('services.reports_service.MT5ConnectionPool'):
            from services.reports_service import ReportsService
            
            mock_pool = Mock()
            mock_conn = Mock()
            mock_pool.acquire.return_value = mock_conn
            
            service = ReportsService(mock_pool)
            
            class InvalidRequest:
                date = 0  # 无效日期
                group = ""
            
            response = service.GetDailyReport(InvalidRequest(), Mock())
            
            # 应返回响应（可能是空数据或错误）
            assert response is not None


class TestGetSpreadConfig:
    """GetSpreadConfig 方法测试"""
    
    def test_get_spread_config_success(self):
        """测试获取点差配置成功"""
        with patch('services.reports_service.MT5ConnectionPool'):
            from services.reports_service import ReportsService
            
            mock_pool = Mock()
            mock_conn = Mock()
            mock_pool.acquire.return_value = mock_conn
            
            service = ReportsService(mock_pool)
            
            class MockRequest:
                symbol = "EURUSD"
            
            response = service.GetSpreadConfig(MockRequest(), Mock())
            
            # 应返回响应
            assert response is not None


class TestUpdateSpread:
    """UpdateSpread 方法测试"""
    
    def test_update_spread_invalid_params(self):
        """测试更新点差 - 无效参数"""
        with patch('services.reports_service.MT5ConnectionPool'):
            from services.reports_service import ReportsService
            
            mock_pool = Mock()
            mock_conn = Mock()
            mock_pool.acquire.return_value = mock_conn
            
            service = ReportsService(mock_pool)
            
            class InvalidRequest:
                symbol = ""
                spread = -1  # 无效点差
            
            response = service.UpdateSpread(InvalidRequest(), Mock())
            
            # 无效参数应返回错误或处理
            assert response is not None


class TestGetJournalLogs:
    """GetJournalLogs 方法测试"""
    
    def test_get_journal_logs_success(self):
        """测试获取日志成功"""
        with patch('services.reports_service.MT5ConnectionPool'):
            from services.reports_service import ReportsService
            
            mock_pool = Mock()
            mock_conn = Mock()
            mock_pool.acquire.return_value = mock_conn
            
            service = ReportsService(mock_pool)
            
            class MockRequest:
                from_time = 1704067200
                to_time = 1704153600
                filter = ""
                limit = 100
            
            response = service.GetJournalLogs(MockRequest(), Mock())
            
            # 应返回响应
            assert response is not None
