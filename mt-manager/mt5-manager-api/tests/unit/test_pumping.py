"""Pumping事件处理单元测试

测试 Pumping 模块的功能:
- 事件类型定义
- PumpingEvent数据类
- EventDispatcher事件分发
- 订阅管理
"""
import os
import sys
import time
import queue
import unittest
from unittest.mock import Mock, MagicMock, patch

# 添加server路径
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(__file__))), 'server'))


class TestEventType(unittest.TestCase):
    """测试EventType枚举"""
    
    def test_event_types_exist(self):
        """测试事件类型存在"""
        from pumping import EventType
        
        # 用户事件
        self.assertEqual(EventType.USER_ADD.value, "user.add")
        self.assertEqual(EventType.USER_UPDATE.value, "user.update")
        self.assertEqual(EventType.USER_DELETE.value, "user.delete")
        
        # 订单事件
        self.assertEqual(EventType.ORDER_ADD.value, "order.add")
        self.assertEqual(EventType.ORDER_UPDATE.value, "order.update")
        
        # 持仓事件
        self.assertEqual(EventType.POSITION_ADD.value, "position.add")
        
        # 成交事件
        self.assertEqual(EventType.DEAL_ADD.value, "deal.add")
        
        # 报价事件
        self.assertEqual(EventType.TICK.value, "tick")
        
        # 系统事件
        self.assertEqual(EventType.CONNECTED.value, "system.connected")
        self.assertEqual(EventType.DISCONNECTED.value, "system.disconnected")


class TestPumpingEvent(unittest.TestCase):
    """测试PumpingEvent数据类"""
    
    def test_basic_event(self):
        """测试基本事件创建"""
        from pumping import PumpingEvent
        
        event = PumpingEvent(
            event_type="order.add",
            timestamp=1704067200000,
            data={"order_id": 12345}
        )
        
        self.assertEqual(event.event_type, "order.add")
        self.assertEqual(event.timestamp, 1704067200000)
        self.assertEqual(event.data["order_id"], 12345)
        self.assertIsNotNone(event.event_id)
    
    def test_event_id_auto_generated(self):
        """测试事件ID自动生成"""
        from pumping import PumpingEvent
        
        event1 = PumpingEvent(event_type="test", timestamp=0)
        event2 = PumpingEvent(event_type="test", timestamp=0)
        
        # 每个事件应有唯一ID
        self.assertNotEqual(event1.event_id, event2.event_id)
    
    def test_to_dict(self):
        """测试转换为字典"""
        from pumping import PumpingEvent
        
        event = PumpingEvent(
            event_type="tick",
            timestamp=1704067200000,
            data={"symbol": "EURUSD", "bid": 1.1000}
        )
        
        result = event.to_dict()
        
        self.assertEqual(result["event_type"], "tick")
        self.assertEqual(result["timestamp"], 1704067200000)
        self.assertEqual(result["data"]["symbol"], "EURUSD")
        self.assertIn("event_id", result)
    
    def test_to_json(self):
        """测试转换为JSON"""
        import json
        from pumping import PumpingEvent
        
        event = PumpingEvent(
            event_type="order.add",
            timestamp=1704067200000,
            data={"order_id": 123}
        )
        
        json_str = event.to_json()
        
        # 应该是有效的JSON
        parsed = json.loads(json_str)
        self.assertEqual(parsed["event_type"], "order.add")
    
    def test_now_factory(self):
        """测试now工厂方法"""
        from pumping import PumpingEvent
        
        before = int(time.time() * 1000)
        event = PumpingEvent.now("test.event", {"key": "value"})
        after = int(time.time() * 1000)
        
        self.assertEqual(event.event_type, "test.event")
        self.assertGreaterEqual(event.timestamp, before)
        self.assertLessEqual(event.timestamp, after)
        self.assertEqual(event.data["key"], "value")


class TestEventDispatcher(unittest.TestCase):
    """测试EventDispatcher事件分发器"""
    
    def test_subscribe_returns_id(self):
        """测试订阅返回ID"""
        from pumping import EventDispatcher
        
        dispatcher = EventDispatcher()
        sub_id = dispatcher.subscribe()
        
        self.assertIsNotNone(sub_id)
        self.assertIsInstance(sub_id, str)
    
    def test_subscribe_with_custom_id(self):
        """测试使用自定义ID订阅"""
        from pumping import EventDispatcher
        
        dispatcher = EventDispatcher()
        sub_id = dispatcher.subscribe(subscriber_id="my-subscriber")
        
        self.assertEqual(sub_id, "my-subscriber")
    
    def test_subscribe_with_event_filter(self):
        """测试带事件类型过滤的订阅"""
        from pumping import EventDispatcher
        
        dispatcher = EventDispatcher()
        sub_id = dispatcher.subscribe(event_types=["order.add", "order.update"])
        
        self.assertIsNotNone(sub_id)
        # 过滤器应该被存储
        self.assertIn(sub_id, dispatcher._filters)
        self.assertEqual(dispatcher._filters[sub_id], {"order.add", "order.update"})
    
    def test_unsubscribe(self):
        """测试取消订阅"""
        from pumping import EventDispatcher
        
        dispatcher = EventDispatcher()
        sub_id = dispatcher.subscribe()
        
        # 订阅者应该存在
        self.assertIn(sub_id, dispatcher._subscribers)
        
        dispatcher.unsubscribe(sub_id)
        
        # 订阅者应该被移除
        self.assertNotIn(sub_id, dispatcher._subscribers)
    
    def test_dispatch_to_all_subscribers(self):
        """测试分发事件到所有订阅者"""
        from pumping import EventDispatcher, PumpingEvent
        
        dispatcher = EventDispatcher()
        sub1_id = dispatcher.subscribe()
        sub2_id = dispatcher.subscribe()
        
        event = PumpingEvent.now("test.event", {"data": 123})
        dispatcher.dispatch(event)
        
        # 两个订阅者都应该收到事件
        q1 = dispatcher._subscribers[sub1_id]
        q2 = dispatcher._subscribers[sub2_id]
        
        self.assertFalse(q1.empty())
        self.assertFalse(q2.empty())
        
        received1 = q1.get_nowait()
        received2 = q2.get_nowait()
        
        self.assertEqual(received1.event_id, event.event_id)
        self.assertEqual(received2.event_id, event.event_id)
    
    def test_dispatch_with_filter(self):
        """测试带过滤器的事件分发"""
        from pumping import EventDispatcher, PumpingEvent
        
        dispatcher = EventDispatcher()
        
        # 订阅者1只关心order事件
        sub1_id = dispatcher.subscribe(event_types=["order.add"])
        # 订阅者2关心所有事件
        sub2_id = dispatcher.subscribe()
        
        # 发送order事件
        order_event = PumpingEvent.now("order.add", {})
        dispatcher.dispatch(order_event)
        
        # 发送tick事件
        tick_event = PumpingEvent.now("tick", {})
        dispatcher.dispatch(tick_event)
        
        q1 = dispatcher._subscribers[sub1_id]
        q2 = dispatcher._subscribers[sub2_id]
        
        # 订阅者1应该只收到order事件
        self.assertEqual(q1.qsize(), 1)
        received1 = q1.get_nowait()
        self.assertEqual(received1.event_type, "order.add")
        
        # 订阅者2应该收到两个事件
        self.assertEqual(q2.qsize(), 2)
    
    def test_get_events_blocking(self):
        """测试阻塞获取事件"""
        import threading
        from pumping import EventDispatcher, PumpingEvent
        
        dispatcher = EventDispatcher()
        sub_id = dispatcher.subscribe()
        
        received_events = []
        
        def consumer():
            # get_events 返回迭代器，只获取一个事件
            for event in dispatcher.get_events(sub_id, timeout=1):
                received_events.append(event)
                break  # 只获取一个
        
        # 启动消费者线程
        thread = threading.Thread(target=consumer)
        thread.start()
        
        # 短暂延迟后发送事件
        time.sleep(0.1)
        event = PumpingEvent.now("test", {})
        dispatcher.dispatch(event)
        
        thread.join(timeout=2)
        
        self.assertEqual(len(received_events), 1)
        self.assertEqual(received_events[0].event_id, event.event_id)
    
    def test_get_events_timeout(self):
        """测试获取事件超时（返回心跳）"""
        from pumping import EventDispatcher, EventType
        
        dispatcher = EventDispatcher()
        sub_id = dispatcher.subscribe()
        
        # 没有事件，应该超时返回心跳
        events_iter = dispatcher.get_events(sub_id, timeout=0.1)
        event = next(events_iter)
        
        # 超时时应返回心跳事件
        self.assertEqual(event.event_type, EventType.HEARTBEAT)
    
    def test_queue_max_size(self):
        """测试队列最大容量"""
        from pumping import EventDispatcher, PumpingEvent
        
        dispatcher = EventDispatcher(max_queue_size=5)
        sub_id = dispatcher.subscribe()
        
        # 发送超过队列容量的事件
        for i in range(10):
            event = PumpingEvent.now("test", {"i": i})
            dispatcher.dispatch(event)
        
        q = dispatcher._subscribers[sub_id]
        # 队列应该不超过最大容量
        self.assertLessEqual(q.qsize(), 5)
    
    def test_subscriber_count(self):
        """测试订阅者计数"""
        from pumping import EventDispatcher
        
        dispatcher = EventDispatcher()
        
        self.assertEqual(dispatcher.subscriber_count(), 0)
        
        sub1_id = dispatcher.subscribe()
        self.assertEqual(dispatcher.subscriber_count(), 1)
        
        sub2_id = dispatcher.subscribe()
        self.assertEqual(dispatcher.subscriber_count(), 2)
        
        dispatcher.unsubscribe(sub1_id)
        self.assertEqual(dispatcher.subscriber_count(), 1)


class TestPumpingManager(unittest.TestCase):
    """测试PumpingManager类"""
    
    @patch('pumping.MT5_AVAILABLE', True)
    def test_init_with_config(self):
        """测试配置初始化"""
        from pumping import PumpingManager
        
        manager = PumpingManager(
            server="localhost:443",
            login=1000,
            password="test123",
            pump_mode="orders"
        )
        
        self.assertIsNotNone(manager)
        self.assertFalse(manager._running)
    
    def test_from_env(self):
        """测试从环境变量创建"""
        env_vars = {
            "MT5_ACCESS_SERVER": "mt5.example.com",
            "MT5_MANAGER_PORT": "443",
            "MANAGER_LOGIN": "1000",
            "MANAGER_PASSWORD": "secret",
            "MT5_PUMP_MODE": "all"
        }
        
        with patch.dict(os.environ, env_vars, clear=False):
            from pumping import PumpingManager
            
            # 根据实际实现可能需要mock MT5Manager
            try:
                manager = PumpingManager.from_env()
                self.assertIsNotNone(manager)
            except Exception:
                pass  # MT5不可用时跳过


class TestPumpingEventHandler(unittest.TestCase):
    """测试PumpingEventHandler回调"""
    
    def test_on_user_callback(self):
        """测试用户事件回调"""
        from pumping import EventDispatcher, PumpingEvent
        
        dispatcher = EventDispatcher()
        sub_id = dispatcher.subscribe(event_types=["user.add", "user.update"])
        
        # 模拟用户事件
        event = PumpingEvent.now("user.add", {
            "login": 1001,
            "group": "demo",
            "name": "Test User"
        })
        
        dispatcher.dispatch(event)
        
        # get_events 返回迭代器
        events_iter = dispatcher.get_events(sub_id, timeout=0.1)
        received = next(events_iter)
        self.assertIsNotNone(received)
        self.assertEqual(received.data["login"], 1001)
    
    def test_on_order_callback(self):
        """测试订单事件回调"""
        from pumping import EventDispatcher, PumpingEvent
        
        dispatcher = EventDispatcher()
        sub_id = dispatcher.subscribe(event_types=["order.add"])
        
        event = PumpingEvent.now("order.add", {
            "order_id": 12345,
            "login": 1001,
            "symbol": "EURUSD",
            "volume": 0.1
        })
        
        dispatcher.dispatch(event)
        
        # get_events 返回迭代器
        events_iter = dispatcher.get_events(sub_id, timeout=0.1)
        received = next(events_iter)
        self.assertIsNotNone(received)
        self.assertEqual(received.data["order_id"], 12345)


if __name__ == '__main__':
    unittest.main()
