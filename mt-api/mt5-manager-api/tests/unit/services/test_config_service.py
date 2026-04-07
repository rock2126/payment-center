"""ConfigService 单元测试"""
import pytest
from unittest.mock import Mock, patch, MagicMock


class TestConfigServiceInit:
    """ConfigService 初始化测试"""
    
    def test_init_with_pool(self):
        """测试使用连接池初始化"""
        with patch('services.config_service.MT5ConnectionPool'):
            from services.config_service import ConfigService
            
            mock_pool = Mock()
            mock_pool.stats.return_value = {}
            
            service = ConfigService(mock_pool)
            
            assert service._pool is mock_pool

    def test_methods_list(self):
        """测试 METHODS 列表定义"""
        with patch('services.config_service.MT5ConnectionPool'):
            from services.config_service import ConfigService
            
            expected_methods = [
                "GetServerConfig",
                "UpdateServerConfig",
                "GetHolidays",
                "AddHoliday",
                "DeleteHoliday",
                "GetRoutes",
                "UpdateRoute",
                "GetDataSources",
            ]
            
            assert ConfigService.METHODS == expected_methods


class TestGetServerConfig:
    """GetServerConfig 方法测试"""
    
    def test_get_server_config_success(self):
        """测试获取服务器配置成功"""
        with patch('services.config_service.MT5ConnectionPool'):
            from services.config_service import ConfigService
            
            mock_pool = Mock()
            mock_conn = Mock()
            mock_pool.acquire.return_value = mock_conn
            
            service = ConfigService(mock_pool)
            
            response = service.GetServerConfig(Mock(), Mock())
            
            assert response.ret_code == 0
            assert response.config is not None
            mock_pool.release.assert_called_once_with(mock_conn)

    def test_get_server_config_exception(self):
        """测试获取服务器配置异常"""
        with patch('services.config_service.MT5ConnectionPool'):
            from services.config_service import ConfigService
            
            mock_pool = Mock()
            mock_pool.acquire.side_effect = Exception("Pool error")
            
            service = ConfigService(mock_pool)
            
            response = service.GetServerConfig(Mock(), Mock())
            
            assert response.ret_code == -1
            assert "failed" in response.ret_msg.lower()


class TestUpdateServerConfig:
    """UpdateServerConfig 方法测试"""
    
    def test_update_server_config_success(self):
        """测试更新服务器配置成功"""
        with patch('services.config_service.MT5ConnectionPool'):
            from services.config_service import ConfigService
            
            mock_pool = Mock()
            
            service = ConfigService(mock_pool)
            
            response = service.UpdateServerConfig(Mock(), Mock())
            
            assert response.ret_code == 0
            assert "success" in response.ret_msg.lower()


class TestGetHolidays:
    """GetHolidays 方法测试"""
    
    def test_get_holidays_exception(self):
        """测试获取假期列表 - 异常处理"""
        with patch('services.config_service.MT5ConnectionPool'):
            from services.config_service import ConfigService
            
            mock_pool = Mock()
            mock_pool.acquire.side_effect = Exception("Connection failed")
            
            service = ConfigService(mock_pool)
            
            response = service.GetHolidays(Mock(), Mock())
            
            # 异常应返回错误
            assert response.ret_code == -1


class TestAddHoliday:
    """AddHoliday 方法测试"""
    
    def test_add_holiday_exception(self):
        """测试添加假期 - 异常处理"""
        with patch('services.config_service.MT5ConnectionPool'):
            from services.config_service import ConfigService
            
            mock_pool = Mock()
            mock_pool.acquire.side_effect = Exception("Add holiday failed")
            
            service = ConfigService(mock_pool)
            
            class MockRequest:
                name = "Test Holiday"
                start_date = 1704067200
                end_date = 1704153600
            
            response = service.AddHoliday(MockRequest(), Mock())
            
            # 异常应返回错误
            assert response.ret_code == -1


class TestDeleteHoliday:
    """DeleteHoliday 方法测试"""
    
    def test_delete_holiday_exception(self):
        """测试删除假期 - 异常处理"""
        with patch('services.config_service.MT5ConnectionPool'):
            from services.config_service import ConfigService
            
            mock_pool = Mock()
            mock_pool.acquire.side_effect = Exception("Delete failed")
            
            service = ConfigService(mock_pool)
            
            class MockRequest:
                holiday_id = 1
            
            response = service.DeleteHoliday(MockRequest(), Mock())
            
            # 异常应返回错误
            assert response.ret_code == -1
