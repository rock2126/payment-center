"""MT5 监控服务

提供系统监控和指标查询:
- 在线用户监控
- 连接池状态
- 服务健康检查
- 性能指标统计

特点:
- 实时系统状态
- Pumping 事件统计
- 批量操作性能追踪
"""
import logging
import time
import threading
from typing import Dict, Optional

import MT5Manager as mt5manager
import pb2 as pb
from pb2 import mt5_service_pb2_grpc as rpc

from .base_service import BaseService, with_pool_connection
from connection_pool import MT5ConnectionPool
from mt5_utils import SUCCESS, ERROR_GENERIC, get_current_timestamp, get_mt5_error_message

logger = logging.getLogger(__name__)


class MonitoringService(BaseService, rpc.MT5ManagerServicer):
    """MT5 监控服务
    
    包含的方法:
    - GetOnlineUsers: 获取在线用户列表
    - GetSystemMetrics: 获取系统指标
    - GetConnectionPoolStats: 获取连接池统计
    - GetSubscriberStats: 获取 Pumping 订阅者统计
    - HealthCheck: 健康检查
    - GetServerTime: 获取服务器时间
    
    注意: 在 standalone 模式 (SERVICE_MODE=monitoring) 下，
    notification_service/quotes_service/async_trade_service 为 None，
    相关跨服务指标将返回默认值。
    """
    
    METHODS = [
        "GetOnlineUsers",
        "GetSystemMetrics",
        "GetConnectionPoolStats",
        "GetSubscriberStats",
        "HealthCheck",
        "GetServerTime",
    ]
    
    def __init__(
        self, 
        pool: MT5ConnectionPool,
        pumping_manager=None,
        notification_service=None,
        quotes_service=None,
        async_trade_service=None,
    ):
        super().__init__(pool)
        self.pumping_manager = pumping_manager
        self.notification_service = notification_service
        self.quotes_service = quotes_service
        self.async_trade_service = async_trade_service
        
        # 指标收集
        self._metrics = {
            'requests_total': 0,
            'requests_success': 0,
            'requests_error': 0,
            'start_time': time.time(),
        }
        self._metrics_lock = threading.Lock()
        
        # 时区缓存 (5 分钟有效期)
        self._timezone_cache = None
        self._timezone_cache_time = 0
        self._timezone_cache_lock = threading.Lock()
        self._TIMEZONE_CACHE_DURATION = 300  # 5 分钟
        
        logger.info("MonitoringService initialized with %d methods", len(self.METHODS))
    
    def _update_timezone_cache(self, api):
        """从 MT5 API 更新时区缓存"""
        try:
            time_config = api.TimeGet()
            if time_config and time_config is not False:
                timezone_offset = 0
                timezone_name = "UTC"
                daylight_offset = 0
                daylight_active = False
                
                # MT5 TimeZone 单位是分钟，需要转换为小时
                if hasattr(time_config, 'TimeZone'):
                    tz_minutes = int(time_config.TimeZone)
                    timezone_offset = tz_minutes // 60
                    if timezone_offset > 0:
                        timezone_name = f"UTC+{timezone_offset}"
                    elif timezone_offset < 0:
                        timezone_name = f"UTC{timezone_offset}"
                    else:
                        timezone_name = "UTC"
                # 读取夏令时信息
                if hasattr(time_config, 'Daylight'):
                    daylight_minutes = int(time_config.Daylight)
                    daylight_offset = daylight_minutes // 60
                if hasattr(time_config, 'DaylightState'):
                    daylight_active = bool(time_config.DaylightState)
                
                # 更新缓存
                with self._timezone_cache_lock:
                    self._timezone_cache = {
                        'timezone_offset': timezone_offset,
                        'timezone_name': timezone_name,
                        'daylight_offset': daylight_offset,
                        'daylight_active': daylight_active,
                    }
                    self._timezone_cache_time = time.time()
                logger.debug("GetServerTime: timezone cache updated, offset=%d, name=%s", 
                            timezone_offset, timezone_name)
        except Exception as e:
            logger.warning("TimeGet() failed: %s", e)
    
    def _timeout_error_response(self, method_name: str, error_msg: str):
        """生成超时错误响应"""
        from mt5_utils import ERROR_TIMEOUT, get_current_timestamp
        if method_name == "GetOnlineUsers":
            return pb.GetOnlineUsersResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg=f"连接超时: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "GetSystemMetrics":
            return pb.GetSystemMetricsResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg=f"连接超时: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "GetConnectionPoolStats":
            return pb.GetConnectionPoolStatsResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg=f"连接超时: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "HealthCheck":
            return pb.HealthCheckResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg=f"连接超时: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "GetServerTime":
            return pb.GetServerTimeResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg=f"连接超时: {error_msg}",
                time_now=get_current_timestamp(),
            )
        raise ValueError(f"Unknown method: {method_name}")

    def _unknown_error_response(self, method_name: str, error_msg: str):
        """生成未知错误响应"""
        from mt5_utils import ERROR_GENERIC, get_current_timestamp
        if method_name == "GetOnlineUsers":
            return pb.GetOnlineUsersResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "GetSystemMetrics":
            return pb.GetSystemMetricsResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "GetConnectionPoolStats":
            return pb.GetConnectionPoolStatsResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "HealthCheck":
            return pb.HealthCheckResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "GetServerTime":
            return pb.GetServerTimeResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(),
            )
        raise ValueError(f"Unknown method: {method_name}")

    @with_pool_connection
    def GetOnlineUsers(self, request, context, _conn_wrapper):
        """获取在线用户列表
        
        查询当前连接到 MT5 服务器的用户
        """
        conn = _conn_wrapper.api
        
        try:
            # 使用 MT5 API 获取在线用户
            # 不同版本的 MT5 API 可能方法不同
            online_users = []
            
            if hasattr(conn, 'OnlineRequest'):
                # 查询在线用户
                users = conn.OnlineRequest()
                if users:
                    for user in users:
                        online_users.append({
                            'login': int(getattr(user, 'Login', 0)),
                            'group': str(getattr(user, 'Group', '')),
                            'ip': str(getattr(user, 'IP', '')),
                            'connected_at': int(getattr(user, 'ConnectTime', 0)),
                        })
            elif hasattr(conn, 'OnlineGet'):
                # 另一种可能的API
                count = conn.OnlineGet()
                logger.info("Online users count: %d", count)
            
            logger.info("GetOnlineUsers: found %d online users", len(online_users))
            
            result = pb.GetOnlineUsersResponse.Result(
                users=[pb.GetOnlineUsersResponse.OnlineUser(
                    login=u['login'],
                    group=u['group'],
                    ip=u['ip'],
                    connected_at=u['connected_at'],
                ) for u in online_users],
                total=len(online_users),
            )
            
            return pb.GetOnlineUsersResponse(
                ret_code=SUCCESS,
                ret_msg=f"查询成功: {len(online_users)} 个在线用户",
                time_now=get_current_timestamp(),
                result=result,
            )
            
        except Exception as e:
            error_msg = get_mt5_error_message(conn) or str(e)
            logger.error("GetOnlineUsers failed: %s", error_msg, exc_info=True)
            return pb.GetOnlineUsersResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"查询失败: {error_msg}",
                time_now=get_current_timestamp(),
            )
    
    def GetSystemMetrics(self, request, context):
        """获取系统指标
        
        返回服务运行时间、请求统计等
        注意: 避免长时间持有锁，防止高并发时阻塞
        """
        with self._metrics_lock:
            uptime = int(time.time() - self._metrics['start_time'])
            
            metrics = {
                'uptime_seconds': uptime,
                'requests_total': self._metrics['requests_total'],
                'requests_success': self._metrics['requests_success'],
                'requests_error': self._metrics['requests_error'],
                'success_rate': (
                    self._metrics['requests_success'] / self._metrics['requests_total']
                    if self._metrics['requests_total'] > 0 else 0.0
                ),
            }
        
        # 添加 Pumping 指标
        if self.pumping_manager:
            metrics['pumping_connected'] = self.pumping_manager.is_connected
            metrics['pumping_subscribers'] = self.pumping_manager.dispatcher.subscriber_count()
            # 添加详细订阅者统计（包含僵尸检测）
            subscriber_stats = self.pumping_manager.dispatcher.get_stats()
            metrics['pumping_subscriber_details'] = subscriber_stats.get('subscribers', {})
            # 统计僵尸数量
            zombie_count = sum(1 for s in subscriber_stats.get('subscribers', {}).values() if s.get('is_zombie'))
            metrics['pumping_zombie_subscribers'] = zombie_count
        
        # 添加 NotificationService 指标
        if self.notification_service:
            metrics['active_streams'] = self.notification_service.get_active_stream_count()
        
        # 添加 QuotesService 指标 - 使用非阻塞方式获取，避免长时间等待锁
        if self.quotes_service:
            # 尝试获取锁，最多等待 0.5 秒
            acquired = self.quotes_service._lock.acquire(timeout=0.5)
            if acquired:
                try:
                    metrics['cached_quotes'] = len(self.quotes_service.latest_quotes)
                    metrics['kline_symbols'] = sum(
                        len(agg.klines) for agg in self.quotes_service.aggregators.values()
                    )
                finally:
                    self.quotes_service._lock.release()
            else:
                # 无法获取锁，使用默认值
                metrics['cached_quotes'] = -1  # 表示无法获取
                metrics['kline_symbols'] = -1
                logger.warning("GetSystemMetrics: failed to acquire quotes_service lock within 0.5s")
        
        logger.info("GetSystemMetrics: uptime=%ds requests=%d",
                    uptime, self._metrics['requests_total'])
        
        result = pb.GetSystemMetricsResponse.Result(
            cpu_usage=0.0,  # TODO: 实际实现 CPU 监控
            memory_usage=0.0,  # TODO: 实际实现内存监控
            active_connections=self._pool.stats().get('total_connections', 0),
            pending_orders=0,
            orders_per_second=(
                self._metrics['requests_total'] / uptime if uptime > 0 else 0.0
            ),
            uptime_seconds=uptime,
        )
        
        return pb.GetSystemMetricsResponse(
            ret_code=SUCCESS,
            ret_msg="指标查询成功",
            time_now=get_current_timestamp(),
            result=result,
        )
    
    def GetConnectionPoolStats(self, request, context):
        """获取连接池统计"""
        stats = self._pool.stats()
        
        result = pb.GetConnectionPoolStatsResponse.Result(
            pool_size=self._pool.max_connections,
            active=stats.get('total_connections', 0) - stats.get('available_connections', 0),
            idle=stats.get('available_connections', 0),
            timeout_count=stats.get('acquire_timeout_count', 0),  # 历史超时次数
            avg_wait_time_ms=0.0,  # TODO: 实际跟踪等待时间
            pending=stats.get('waiting_count', 0),  # 当前等待的请求数
        )
        
        return pb.GetConnectionPoolStatsResponse(
            ret_code=SUCCESS,
            ret_msg="连接池统计",
            time_now=get_current_timestamp(),
            result=result,
        )
    
    def GetSubscriberStats(self, request, context):
        """获取 gRPC 订阅者统计
        
        返回 Pumping 订阅者详情，包括队列状态、丢弃数、空闲时间等
        """
        subscriber_count = 0
        zombie_count = 0
        max_queue_size = 0
        active_streams = 0
        pumping_connected = False
        subscribers = []
        
        if self.pumping_manager:
            pumping_connected = self.pumping_manager.is_connected
            stats = self.pumping_manager.dispatcher.get_stats()
            subscriber_count = stats.get('subscriber_count', 0)
            max_queue_size = stats.get('max_queue_size', 0)
            
            # 使用和清理相同的阈值 (120s)
            from pumping import EventDispatcher
            zombie_threshold = EventDispatcher.ZOMBIE_IDLE_THRESHOLD
            
            for sub_id, sub_info in stats.get('subscribers', {}).items():
                idle_time = sub_info.get('idle_time', 0)
                is_zombie = idle_time > zombie_threshold  # 使用清理阈值判断僵尸
                if is_zombie:
                    zombie_count += 1
                    
                subscribers.append(pb.GetSubscriberStatsResponse.SubscriberInfo(
                    subscriber_id=sub_id,
                    queue_size=sub_info.get('queue_size', 0),
                    dropped_count=sub_info.get('dropped_count', 0),
                    idle_time=idle_time,
                    get_count=sub_info.get('get_count', 0),
                    is_zombie=is_zombie,
                ))
        
        if self.notification_service:
            active_streams = self.notification_service.get_active_stream_count()
        
        result = pb.GetSubscriberStatsResponse.Result(
            subscriber_count=subscriber_count,
            zombie_count=zombie_count,
            max_queue_size=max_queue_size,
            active_streams=active_streams,
            pumping_connected=pumping_connected,
            subscribers=subscribers,
        )
        
        logger.info("GetSubscriberStats: count=%d zombies=%d streams=%d pumping=%s",
                    subscriber_count, zombie_count, active_streams, pumping_connected)
        
        return pb.GetSubscriberStatsResponse(
            ret_code=SUCCESS,
            ret_msg="订阅者统计",
            time_now=get_current_timestamp(),
            result=result,
        )
    
    def HealthCheck(self, request, context):
        """健康检查
        
        检查所有关键组件状态
        """
        checks = {}
        overall_healthy = True
        
        # 检查连接池
        try:
            conn_wrapper = self._pool.acquire(timeout=1.0)
            self._pool.release(conn_wrapper)
            checks['connection_pool'] = 'healthy'
        except Exception as e:
            checks['connection_pool'] = f'unhealthy: {e}'
            overall_healthy = False
        
        # 检查 Pumping
        if self.pumping_manager:
            checks['pumping'] = 'connected' if self.pumping_manager.is_connected else 'disconnected'
            if not self.pumping_manager.is_connected:
                overall_healthy = False
        
        # 检查 Redis
        if self.quotes_service and self.quotes_service.redis_cache:
            if self.quotes_service.redis_cache.enabled:
                try:
                    self.quotes_service.redis_cache._client.ping()
                    checks['redis'] = 'healthy'
                except Exception as e:
                    checks['redis'] = f'unhealthy: {e}'
                    # Redis 不影响核心功能，不标记为 overall_unhealthy
        
        status = 'healthy' if overall_healthy else 'unhealthy'
        
        logger.info("HealthCheck: status=%s checks=%s", status, checks)
        
        components = [
            pb.HealthCheckResponse.ComponentStatus(
                name=name,
                status='healthy' if 'healthy' in value or 'connected' in value else 'unhealthy',
                message=value,
            )
            for name, value in checks.items()
        ]
        
        result = pb.HealthCheckResponse.Result(
            status=status,
            components=components,
        )
        
        return pb.HealthCheckResponse(
            ret_code=SUCCESS if overall_healthy else ERROR_GENERIC,
            ret_msg=status,
            time_now=get_current_timestamp(),
            result=result,
        )
    
    def record_request(self, success: bool = True):
        """记录请求统计"""
        with self._metrics_lock:
            self._metrics['requests_total'] += 1
            if success:
                self._metrics['requests_success'] += 1
            else:
                self._metrics['requests_error'] += 1

    def GetServerTime(self, request, context):
        """获取 MT5 服务器时间
        
        返回 MT5 服务器当前时间和时区信息
        时区信息缓存 5 分钟（时区很少变化）
        服务器时间每次都获取最新值
        """
        try:
            server_time = None
            timezone_offset = 0
            timezone_name = "UTC"
            daylight_offset = 0
            daylight_active = False
            
            # 检查时区缓存是否有效
            use_cache = False
            with self._timezone_cache_lock:
                if self._timezone_cache and (time.time() - self._timezone_cache_time) < self._TIMEZONE_CACHE_DURATION:
                    timezone_offset = self._timezone_cache['timezone_offset']
                    timezone_name = self._timezone_cache['timezone_name']
                    daylight_offset = self._timezone_cache['daylight_offset']
                    daylight_active = self._timezone_cache['daylight_active']
                    use_cache = True
            
            # 使用连接池获取时间
            pool_conn = None
            try:
                pool_conn = self._pool.acquire(timeout=5.0)
                if pool_conn:
                    api = pool_conn.api
                    # 获取服务器时间
                    if hasattr(api, 'TimeServer'):
                        server_time = api.TimeServer()
                    
                    # 如果缓存无效，获取时区信息
                    if not use_cache and hasattr(api, 'TimeGet'):
                        self._update_timezone_cache(api)
                        with self._timezone_cache_lock:
                            if self._timezone_cache:
                                timezone_offset = self._timezone_cache['timezone_offset']
                                timezone_name = self._timezone_cache['timezone_name']
                                daylight_offset = self._timezone_cache['daylight_offset']
                                daylight_active = self._timezone_cache['daylight_active']
            finally:
                if pool_conn:
                    self._pool.release(pool_conn)
            
            # 如果无法获取服务器时间，使用当前时间
            if server_time is None:
                server_time = int(time.time())
            
            # server_time 可能是 datetime 对象，转换为 Unix timestamp
            if hasattr(server_time, 'timestamp'):
                server_time = int(server_time.timestamp())
            else:
                server_time = int(server_time)
            
            logger.debug("GetServerTime: server_time=%d, timezone_offset=%d, cached=%s",
                        server_time, timezone_offset, use_cache)
            
            result = pb.GetServerTimeResponse.Result(
                server_time=server_time,
                timezone_offset=timezone_offset,
                timezone_name=timezone_name,
                daylight_offset=daylight_offset,
                daylight_active=daylight_active,
            )
            
            return pb.GetServerTimeResponse(
                ret_code=SUCCESS,
                ret_msg="服务器时间查询成功",
                time_now=get_current_timestamp(),
                result=result,
            )
            
        except Exception as e:
            logger.error("GetServerTime failed: %s", str(e), exc_info=True)
            return pb.GetServerTimeResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"查询失败: {str(e)}",
                time_now=get_current_timestamp(),
            )
