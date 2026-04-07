"""连接池单元测试

测试 MT5ConnectionPool 的核心功能：
- 连接创建和复用
- 获取和归还连接
- 超时处理
- 健康检查
- 优雅关闭

使用 Mock 替代真实的 MT5Manager API，无需实际 MT5 服务器。
"""
import os
import sys
import time
import threading
import unittest
from unittest.mock import Mock, MagicMock, patch
from queue import Empty

# 添加父目录到路径
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class MockManagerAPI:
    """模拟 MT5Manager.ManagerAPI"""
    
    def __init__(self):
        self.connected = False
        self.connect_delay = 0.01  # 模拟连接延迟
        self.healthy = True
        self.user_total_calls = 0
    
    def Connect(self, server, login, password, pump_mode, timeout_ms):
        time.sleep(self.connect_delay)
        self.connected = True
        return True
    
    def Disconnect(self):
        self.connected = False
    
    def UserTotal(self):
        self.user_total_calls += 1
        if not self.healthy:
            raise Exception("Connection unhealthy")
        return 100


class MockMT5Manager:
    """模拟 MT5Manager 模块"""
    ManagerAPI = MockManagerAPI
    
    @staticmethod
    def LastError():
        return "Mock error"


class TestMT5Connection(unittest.TestCase):
    """测试 MT5Connection 类"""
    
    def setUp(self):
        # Mock MT5Manager 模块
        self.mt5_patcher = patch.dict('sys.modules', {'MT5Manager': MockMT5Manager})
        self.mt5_patcher.start()
        
        # 重新导入以使用 mock
        from connection_pool import MT5Connection
        self.MT5Connection = MT5Connection
    
    def tearDown(self):
        self.mt5_patcher.stop()
    
    def test_connection_creation(self):
        """测试连接创建"""
        api = MockManagerAPI()
        pool = Mock()
        conn = self.MT5Connection(api, pool)
        
        self.assertIsNotNone(conn.created_at)
        self.assertEqual(conn.use_count, 0)
        self.assertIs(conn.api, api)
    
    def test_connection_touch(self):
        """测试 touch() 更新使用信息"""
        api = MockManagerAPI()
        pool = Mock()
        conn = self.MT5Connection(api, pool)
        
        old_last_used = conn.last_used_at
        time.sleep(0.01)
        conn.touch()
        
        self.assertEqual(conn.use_count, 1)
        self.assertGreater(conn.last_used_at, old_last_used)
    
    def test_connection_is_healthy(self):
        """测试健康检查"""
        api = MockManagerAPI()
        pool = Mock()
        conn = self.MT5Connection(api, pool)
        
        # 健康连接
        self.assertTrue(conn.is_healthy())
        
        # 不健康连接
        api.healthy = False
        self.assertFalse(conn.is_healthy())
    
    def test_connection_is_expired(self):
        """测试过期检查"""
        api = MockManagerAPI()
        pool = Mock()
        conn = self.MT5Connection(api, pool)
        
        # 未过期
        self.assertFalse(conn.is_expired(max_age=10))
        
        # 已过期（使用很短的 max_age）
        time.sleep(0.02)
        self.assertTrue(conn.is_expired(max_age=0.01))
    
    def test_connection_is_idle_too_long(self):
        """测试空闲时间检查"""
        api = MockManagerAPI()
        pool = Mock()
        conn = self.MT5Connection(api, pool)
        
        # 未空闲太久
        self.assertFalse(conn.is_idle_too_long(max_idle=10))
        
        # 空闲太久
        time.sleep(0.02)
        self.assertTrue(conn.is_idle_too_long(max_idle=0.01))


class TestMT5ConnectionPool(unittest.TestCase):
    """测试 MT5ConnectionPool 类"""
    
    def setUp(self):
        # Mock MT5Manager 模块
        self.mt5_patcher = patch.dict('sys.modules', {'MT5Manager': MockMT5Manager})
        self.mt5_patcher.start()
        
        # 禁用 Prometheus 指标
        os.environ['MT5_POOL_METRICS_ENABLED'] = 'false'
        
        # 重新导入
        import importlib
        import connection_pool
        importlib.reload(connection_pool)
        self.MT5ConnectionPool = connection_pool.MT5ConnectionPool
    
    def tearDown(self):
        self.mt5_patcher.stop()
        if 'MT5_POOL_METRICS_ENABLED' in os.environ:
            del os.environ['MT5_POOL_METRICS_ENABLED']
    
    def test_pool_initialization(self):
        """测试连接池初始化"""
        pool = self.MT5ConnectionPool(
            host="test.server.com",
            port=443,
            login=1000,
            password="test",
            min_connections=2,
            max_connections=5,
        )
        
        try:
            stats = pool.stats()
            self.assertEqual(stats['min_connections'], 2)
            self.assertEqual(stats['max_connections'], 5)
            self.assertEqual(stats['total_connections'], 2)  # min_connections
        finally:
            pool.shutdown()
    
    def test_acquire_and_release(self):
        """测试获取和归还连接"""
        pool = self.MT5ConnectionPool(
            host="test.server.com",
            port=443,
            login=1000,
            password="test",
            min_connections=1,
            max_connections=3,
        )
        
        try:
            # 获取连接
            conn = pool.acquire(timeout=5)
            self.assertIsNotNone(conn)
            
            initial_available = pool.stats()['available_connections']
            
            # 归还连接
            pool.release(conn)
            
            self.assertGreater(
                pool.stats()['available_connections'], 
                initial_available
            )
        finally:
            pool.shutdown()
    
    def test_context_manager(self):
        """测试上下文管理器"""
        pool = self.MT5ConnectionPool(
            host="test.server.com",
            port=443,
            login=1000,
            password="test",
            min_connections=1,
            max_connections=3,
        )
        
        try:
            with pool.get_connection(timeout=5) as conn:
                self.assertIsNotNone(conn)
                self.assertIsNotNone(conn.api)
            
            # 连接应该已归还
            stats = pool.stats()
            self.assertGreater(stats['available_connections'], 0)
        finally:
            pool.shutdown()
    
    def test_concurrent_access(self):
        """测试并发访问"""
        pool = self.MT5ConnectionPool(
            host="test.server.com",
            port=443,
            login=1000,
            password="test",
            min_connections=2,
            max_connections=5,
        )
        
        results = []
        errors = []
        
        def worker(worker_id):
            try:
                with pool.get_connection(timeout=10) as conn:
                    time.sleep(0.05)  # 模拟工作
                    results.append(worker_id)
            except Exception as e:
                errors.append(str(e))
        
        try:
            threads = [
                threading.Thread(target=worker, args=(i,))
                for i in range(10)
            ]
            
            for t in threads:
                t.start()
            
            for t in threads:
                t.join(timeout=30)
            
            self.assertEqual(len(results), 10)
            self.assertEqual(len(errors), 0)
        finally:
            pool.shutdown()
    
    def test_acquire_timeout(self):
        """测试获取连接超时"""
        pool = self.MT5ConnectionPool(
            host="test.server.com",
            port=443,
            login=1000,
            password="test",
            min_connections=1,
            max_connections=1,  # 只有1个连接
        )
        
        try:
            # 获取唯一的连接
            conn = pool.acquire(timeout=5)
            
            # 尝试获取第二个连接应该超时
            with self.assertRaises(TimeoutError):
                pool.acquire(timeout=0.5)
            
            pool.release(conn)
        finally:
            pool.shutdown()
    
    def test_shutdown(self):
        """测试连接池关闭"""
        pool = self.MT5ConnectionPool(
            host="test.server.com",
            port=443,
            login=1000,
            password="test",
            min_connections=3,
            max_connections=5,
        )
        
        # 获取一些连接
        conn1 = pool.acquire(timeout=5)
        conn2 = pool.acquire(timeout=5)
        pool.release(conn1)
        pool.release(conn2)
        
        # 关闭
        pool.shutdown()
        
        # 应该无法再获取连接
        with self.assertRaises(RuntimeError):
            pool.acquire(timeout=1)
        
        stats = pool.stats()
        self.assertEqual(stats['total_connections'], 0)
        self.assertTrue(stats['shutdown'])
    
    def test_stats(self):
        """测试统计信息"""
        pool = self.MT5ConnectionPool(
            host="test.server.com",
            port=443,
            login=1000,
            password="test",
            min_connections=2,
            max_connections=5,
        )
        
        try:
            # 执行一些操作
            with pool.get_connection(timeout=5) as conn:
                pass
            
            stats = pool.stats()
            
            self.assertIn('total_connections', stats)
            self.assertIn('available_connections', stats)
            self.assertIn('connections_created', stats)
            self.assertIn('acquire_count', stats)
            self.assertGreaterEqual(stats['acquire_count'], 1)
        finally:
            pool.shutdown()


class TestPoolMetrics(unittest.TestCase):
    """测试 Prometheus 指标"""
    
    def test_metrics_disabled(self):
        """测试指标禁用"""
        os.environ['MT5_POOL_METRICS_ENABLED'] = 'false'
        
        try:
            # Mock MT5Manager
            with patch.dict('sys.modules', {'MT5Manager': MockMT5Manager}):
                import importlib
                import connection_pool
                importlib.reload(connection_pool)
                
                metrics = connection_pool.PoolMetrics("test")
                self.assertFalse(metrics.enabled)
                
                # 调用方法不应报错
                metrics.inc_acquire()
                metrics.inc_connections_created()
                metrics.update_connection_counts(1, 1, 1, 5)
        finally:
            del os.environ['MT5_POOL_METRICS_ENABLED']


class TestCreatePoolFromEnv(unittest.TestCase):
    """测试从环境变量创建连接池"""
    
    def setUp(self):
        self.mt5_patcher = patch.dict('sys.modules', {'MT5Manager': MockMT5Manager})
        self.mt5_patcher.start()
        os.environ['MT5_POOL_METRICS_ENABLED'] = 'false'
    
    def tearDown(self):
        self.mt5_patcher.stop()
        # 清理环境变量
        for key in list(os.environ.keys()):
            if key.startswith('MT5_POOL_'):
                del os.environ[key]
    
    def test_create_with_defaults(self):
        """测试使用默认值创建"""
        import importlib
        import connection_pool
        importlib.reload(connection_pool)
        
        pool = connection_pool.create_pool_from_env(
            host="test.server.com",
            port=443,
            login=1000,
            password="test",
        )
        
        try:
            # 默认值由环境变量决定，CI 环境设置为 10/20
            self.assertGreaterEqual(pool.min_connections, 5)
            self.assertGreaterEqual(pool.max_connections, pool.min_connections)
        finally:
            pool.shutdown()
    
    def test_create_with_env_vars(self):
        """测试使用环境变量创建"""
        os.environ['MT5_POOL_MIN_CONNECTIONS'] = '3'
        os.environ['MT5_POOL_MAX_CONNECTIONS'] = '10'
        os.environ['MT5_POOL_MAX_AGE'] = '1800'
        
        import importlib
        import connection_pool
        importlib.reload(connection_pool)
        
        pool = connection_pool.create_pool_from_env(
            host="test.server.com",
            port=443,
            login=1000,
            password="test",
        )
        
        try:
            self.assertEqual(pool.min_connections, 3)
            self.assertEqual(pool.max_connections, 10)
            self.assertEqual(pool.max_connection_age, 1800)
        finally:
            pool.shutdown()


if __name__ == '__main__':
    unittest.main(verbosity=2)
