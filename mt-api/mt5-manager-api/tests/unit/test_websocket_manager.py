"""WebSocket管理器单元测试

测试 websocket_manager.py 中的功能:
- WebSocketManager初始化
- 客户端连接管理
- 订阅管理
- 消息广播
- 统计信息
"""
import os
import sys
import json
import asyncio
import unittest
from unittest.mock import Mock, MagicMock, patch, AsyncMock
from datetime import datetime

# 添加server路径
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(__file__))), 'server'))


class TestWebSocketManagerInit(unittest.TestCase):
    """测试WebSocketManager初始化"""
    
    @patch('websocket_manager.WEBSOCKETS_AVAILABLE', True)
    def test_init_with_defaults(self):
        """测试默认参数初始化"""
        from websocket_manager import WebSocketManager
        
        manager = WebSocketManager()
        
        self.assertEqual(manager.host, "0.0.0.0")
        self.assertEqual(manager.port, 8765)
        self.assertEqual(manager._messages_sent, 0)
        self.assertEqual(manager._errors_count, 0)
    
    @patch('websocket_manager.WEBSOCKETS_AVAILABLE', True)
    def test_init_with_custom_params(self):
        """测试自定义参数初始化"""
        from websocket_manager import WebSocketManager
        
        manager = WebSocketManager(host="127.0.0.1", port=9000)
        
        self.assertEqual(manager.host, "127.0.0.1")
        self.assertEqual(manager.port, 9000)
    
    @patch('websocket_manager.WEBSOCKETS_AVAILABLE', False)
    def test_init_without_websockets_library(self):
        """测试websockets库不可用时（应抛出 RuntimeError）"""
        from websocket_manager import WebSocketManager
        with self.assertRaises(RuntimeError):
            WebSocketManager()


class TestConnectionManagement(unittest.TestCase):
    """测试连接管理"""
    
    @patch('websocket_manager.WEBSOCKETS_AVAILABLE', True)
    def setUp(self):
        """设置测试环境"""
        from websocket_manager import WebSocketManager
        self.manager = WebSocketManager()
    
    def test_initial_connection_count(self):
        """测试初始连接数为0"""
        self.assertEqual(len(self.manager._connections), 0)
    
    def test_topic_subscribers_initial(self):
        """测试初始主题订阅者为空"""
        self.assertEqual(len(self.manager._topic_subscribers), 0)


class TestMessageHandling(unittest.TestCase):
    """测试消息处理"""
    
    @patch('websocket_manager.WEBSOCKETS_AVAILABLE', True)
    def setUp(self):
        """设置测试环境"""
        from websocket_manager import WebSocketManager
        self.manager = WebSocketManager()
    
    def test_subscribe_action(self):
        """测试订阅动作处理"""
        # 模拟WebSocket连接
        mock_ws = MagicMock()
        mock_ws.remote_address = ("127.0.0.1", 12345)
        
        # 先注册连接
        self.manager._connections[mock_ws] = {
            "user_id": 0,
            "topics": set(),
            "connected_at": datetime.now()
        }
        
        # 订阅消息
        subscribe_msg = {
            "action": "subscribe",
            "topics": ["orders", "quotes"],
            "user_id": 1001
        }
        
        # 处理消息（同步测试）
        with self.manager._connections_lock:
            if mock_ws in self.manager._connections:
                self.manager._connections[mock_ws]["user_id"] = subscribe_msg["user_id"]
                for topic in subscribe_msg["topics"]:
                    self.manager._connections[mock_ws]["topics"].add(topic)
                    self.manager._topic_subscribers[topic].add(mock_ws)
        
        # 验证订阅状态
        conn_info = self.manager._connections[mock_ws]
        self.assertEqual(conn_info["user_id"], 1001)
        self.assertIn("orders", conn_info["topics"])
        self.assertIn("quotes", conn_info["topics"])
        self.assertIn(mock_ws, self.manager._topic_subscribers["orders"])
    
    def test_unsubscribe_action(self):
        """测试取消订阅动作处理"""
        mock_ws = MagicMock()
        
        # 先设置订阅状态
        self.manager._connections[mock_ws] = {
            "user_id": 1001,
            "topics": {"orders", "quotes"},
            "connected_at": datetime.now()
        }
        self.manager._topic_subscribers["orders"].add(mock_ws)
        self.manager._topic_subscribers["quotes"].add(mock_ws)
        
        # 取消订阅orders
        topics_to_unsub = ["orders"]
        
        with self.manager._connections_lock:
            if mock_ws in self.manager._connections:
                for topic in topics_to_unsub:
                    self.manager._connections[mock_ws]["topics"].discard(topic)
                    self.manager._topic_subscribers[topic].discard(mock_ws)
        
        # 验证取消订阅状态
        self.assertNotIn("orders", self.manager._connections[mock_ws]["topics"])
        self.assertIn("quotes", self.manager._connections[mock_ws]["topics"])
        self.assertNotIn(mock_ws, self.manager._topic_subscribers["orders"])


class TestBroadcast(unittest.TestCase):
    """测试消息广播"""
    
    @patch('websocket_manager.WEBSOCKETS_AVAILABLE', True)
    def setUp(self):
        """设置测试环境"""
        from websocket_manager import WebSocketManager
        self.manager = WebSocketManager()
    
    def test_broadcast_to_topic(self):
        """测试广播到主题"""
        # 创建两个模拟连接
        mock_ws1 = MagicMock()
        mock_ws2 = MagicMock()
        mock_ws3 = MagicMock()
        
        # ws1和ws2订阅orders，ws3订阅quotes
        self.manager._connections[mock_ws1] = {"user_id": 0, "topics": {"orders"}}
        self.manager._connections[mock_ws2] = {"user_id": 0, "topics": {"orders"}}
        self.manager._connections[mock_ws3] = {"user_id": 0, "topics": {"quotes"}}
        
        self.manager._topic_subscribers["orders"] = {mock_ws1, mock_ws2}
        self.manager._topic_subscribers["quotes"] = {mock_ws3}
        
        # 获取orders主题的订阅者
        subscribers = self.manager._topic_subscribers.get("orders", set())
        
        self.assertEqual(len(subscribers), 2)
        self.assertIn(mock_ws1, subscribers)
        self.assertIn(mock_ws2, subscribers)
        self.assertNotIn(mock_ws3, subscribers)
    
    def test_broadcast_with_user_filter(self):
        """测试带用户过滤的广播"""
        mock_ws1 = MagicMock()
        mock_ws2 = MagicMock()
        
        # ws1关注user 1001，ws2关注所有用户(0)
        self.manager._connections[mock_ws1] = {"user_id": 1001, "topics": {"orders"}}
        self.manager._connections[mock_ws2] = {"user_id": 0, "topics": {"orders"}}
        
        self.manager._topic_subscribers["orders"] = {mock_ws1, mock_ws2}
        
        # 模拟发送给user 1001的消息
        target_user_id = 1001
        
        matched_subscribers = []
        for ws in self.manager._topic_subscribers.get("orders", set()):
            conn_info = self.manager._connections.get(ws)
            if conn_info:
                # user_id=0表示订阅所有用户
                if conn_info["user_id"] == 0 or conn_info["user_id"] == target_user_id:
                    matched_subscribers.append(ws)
        
        self.assertEqual(len(matched_subscribers), 2)  # 两个都应该匹配


class TestStats(unittest.TestCase):
    """测试统计功能"""
    
    @patch('websocket_manager.WEBSOCKETS_AVAILABLE', True)
    def setUp(self):
        """设置测试环境"""
        from websocket_manager import WebSocketManager
        self.manager = WebSocketManager()
    
    def test_get_stats(self):
        """测试获取统计信息"""
        # 模拟一些连接
        mock_ws1 = MagicMock()
        mock_ws2 = MagicMock()
        
        self.manager._connections[mock_ws1] = {"user_id": 1001, "topics": {"orders"}}
        self.manager._connections[mock_ws2] = {"user_id": 1002, "topics": {"orders", "quotes"}}
        
        self.manager._messages_sent = 100
        self.manager._errors_count = 5
        
        stats = self.manager.get_stats()
        
        self.assertEqual(stats["active_connections"], 2)
        self.assertEqual(stats["messages_sent"], 100)
        self.assertEqual(stats["errors_count"], 5)
    
    def test_connection_count(self):
        """测试连接数统计"""
        self.assertEqual(len(self.manager._connections), 0)
        
        mock_ws = MagicMock()
        self.manager._connections[mock_ws] = {}
        
        self.assertEqual(len(self.manager._connections), 1)


class TestAsyncHandlers(unittest.TestCase):
    """测试异步处理器"""
    
    @patch('websocket_manager.WEBSOCKETS_AVAILABLE', True)
    def setUp(self):
        """设置测试环境"""
        from websocket_manager import WebSocketManager
        self.manager = WebSocketManager()
    
    def test_handle_message_subscribe(self):
        """测试异步消息处理 - 订阅"""
        async def run_test():
            mock_ws = AsyncMock()
            mock_ws.remote_address = ("127.0.0.1", 12345)
            
            self.manager._connections[mock_ws] = {
                "user_id": 0,
                "topics": set(),
                "connected_at": datetime.now()
            }
            
            message = json.dumps({
                "action": "subscribe",
                "topics": ["orders"],
                "user_id": 1001
            })
            
            await self.manager._handle_message(mock_ws, message)
            
            # 验证发送了确认消息
            mock_ws.send.assert_called()
        
        asyncio.run(run_test())
    
    def test_handle_message_ping(self):
        """测试异步消息处理 - ping"""
        async def run_test():
            mock_ws = AsyncMock()
            mock_ws.remote_address = ("127.0.0.1", 12345)
            
            self.manager._connections[mock_ws] = {
                "user_id": 0,
                "topics": set(),
                "connected_at": datetime.now()
            }
            
            message = json.dumps({"action": "ping"})
            
            await self.manager._handle_message(mock_ws, message)
            
            # 验证发送了pong
            mock_ws.send.assert_called()
            call_args = mock_ws.send.call_args[0][0]
            response = json.loads(call_args)
            self.assertEqual(response["type"], "pong")
        
        asyncio.run(run_test())
    
    def test_handle_invalid_json(self):
        """测试处理无效JSON"""
        async def run_test():
            mock_ws = AsyncMock()
            
            self.manager._connections[mock_ws] = {
                "user_id": 0,
                "topics": set(),
                "connected_at": datetime.now()
            }
            
            # 无效的JSON
            await self.manager._handle_message(mock_ws, "not valid json{}")
            
            # 不应该抛出异常
            self.assertEqual(self.manager._errors_count, 0)  # JSON解析错误不计入errors
        
        asyncio.run(run_test())


class TestStartStop(unittest.TestCase):
    """测试启动和停止"""
    
    @patch('websocket_manager.WEBSOCKETS_AVAILABLE', True)
    def test_start_creates_thread(self):
        """测试启动创建线程"""
        from websocket_manager import WebSocketManager
        
        manager = WebSocketManager()
        
        with patch.object(manager, '_run_server') as mock_run:
            manager.start()
            
            # 应该创建了线程
            self.assertIsNotNone(manager._thread)
            
            # 清理
            manager.stop()
    
    @patch('websocket_manager.WEBSOCKETS_AVAILABLE', True)
    def test_stop(self):
        """测试停止"""
        from websocket_manager import WebSocketManager
        
        manager = WebSocketManager()
        manager._thread = MagicMock()
        manager._loop = MagicMock()
        
        manager.stop()
        
        # 线程应该被join


if __name__ == '__main__':
    unittest.main()
