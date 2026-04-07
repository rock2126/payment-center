"""MT5 异步交易服务

处理批量和异步交易操作:
- BatchClosePositions: 批量平仓（风控、强平）
- CopyTrade: 跟随开平仓（跟单交易）
- BatchSendOrders: 批量下单
- BatchDeleteOrders: 批量删除挂单

特点:
- 支持批量操作
- 异步并发处理
- 适用于风控强平、跟单等场景
"""
import logging
import time
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import List, Dict, Any

import MT5Manager as mt5manager
import pb2 as pb
from pb2 import mt5_service_pb2_grpc as rpc

from .base_service import BaseService, with_pool_connection
from .trade_service import DealerSink
from connection_pool import MT5ConnectionPool
from mt5_utils import (
    SUCCESS, ERROR_INVALID_PARAM, ERROR_TIMEOUT, ERROR_GENERIC,
    GOOD_RET_CODES,
    get_current_timestamp, get_mt5_error_code, get_mt5_error_message,
    mt5_error, resolve_order_type, get_mt5_retcode_desc
)
from cache import RedisCache, CacheKeys

logger = logging.getLogger(__name__)


class AsyncTradeService(BaseService, rpc.MT5ManagerServicer):
    """MT5 异步交易服务
    
    包含的方法:
    - BatchClosePositions: 批量平仓
    - CopyTrade: 跟随开平仓
    - BatchSendOrders: 批量下单
    - BatchDeleteOrders: 批量删除挂单
    """
    
    METHODS = [
        "BatchClosePositions",
        "CopyTrade",
        "BatchSendOrders",
        "BatchDeleteOrders",
    ]
    
    # 超时和重试配置
    DEFAULT_TIMEOUT = 20.0  # 默认操作超时（秒）
    MAX_RETRIES = 2  # 最大重试次数
    RETRY_DELAY = 0.5  # 重试延迟（秒）
    
    # 10036 = Position already closed (SL/TP triggered) — 用户意图已实现
    # 10039 = Close order already exists — 已有平仓单在执行中
    BATCH_CLOSE_OK_RETCODES = set(GOOD_RET_CODES) | {10036, 10039}
    
    def __init__(self, pool: MT5ConnectionPool, max_workers: int = None, cache: 'RedisCache | None' = None):
        super().__init__(pool)
        self._cache = cache
        
        # 动态设置 max_workers：不超过连接池大小的一半
        if max_workers is None:
            max_workers = min(10, max(2, self._pool.max_connections // 2))
        
        self.executor = ThreadPoolExecutor(max_workers=max_workers)
        cache_status = "enabled" if cache and cache.enabled else "disabled"
        logger.info("AsyncTradeService initialized with %d methods, max_workers=%d (pool_size=%d), cache=%s", 
                    len(self.METHODS), max_workers, self._pool.max_connections, cache_status)
    
    def shutdown(self):
        """关闭服务"""
        logger.info("Shutting down AsyncTradeService executor...")
        self.executor.shutdown(wait=True)
        super().shutdown()
    
    def _timeout_error_response(self, method_name: str, error_msg: str):
        """生成超时错误响应"""
        error_code = ERROR_TIMEOUT  # 连接池超时
        if method_name == "BatchClosePositions":
            return pb.BatchClosePositionsResponse(
                ret_code=error_code,
                ret_msg=f"连接超时: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "CopyTrade":
            return pb.CopyTradeResponse(
                ret_code=error_code,
                ret_msg=f"连接超时: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "BatchSendOrders":
            return pb.BatchSendOrdersResponse(
                ret_code=error_code,
                ret_msg=f"连接超时: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "BatchDeleteOrders":
            return pb.BatchDeleteOrdersResponse(
                ret_code=error_code,
                ret_msg=f"连接超时: {error_msg}",
                time_now=get_current_timestamp(),
            )
        raise ValueError(f"Unknown method: {method_name}")

    def _unknown_error_response(self, method_name: str, error_msg: str):
        """生成未知错误响应"""
        if method_name == "BatchClosePositions":
            return pb.BatchClosePositionsResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "CopyTrade":
            return pb.CopyTradeResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "BatchSendOrders":
            return pb.BatchSendOrdersResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(),
            )
        elif method_name == "BatchDeleteOrders":
            return pb.BatchDeleteOrdersResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(),
            )
        raise ValueError(f"Unknown method: {method_name}")
        # 默认返回 None（让异常传播）
        return None

    def _invalidate_user_cache(self, login: int):
        """失效用户相关缓存（交易后调用）"""
        import datetime
        if not login or login <= 0:
            return
        if self._cache and self._cache.enabled:
            try:
                self._cache.delete(CacheKeys.user(login))
                self._cache.delete(CacheKeys.account(login))
                self._cache.delete(CacheKeys.orders(login, "Opened"))
                self._cache.delete(CacheKeys.orders(login, "PendingOnly"))
                self._cache.delete(CacheKeys.positions(login))
                # 清除 deals 和 orders_history 今日缓存，确保平仓后 GetDeals 能返回最新 deal
                import time as time_mod
                today_str = datetime.datetime.utcfromtimestamp(time_mod.time()).strftime("%Y%m%d")
                self._cache.delete(CacheKeys.deals_daily(login, today_str))
                self._cache.delete(CacheKeys.orders_history_daily(login, today_str))
                logger.debug("Invalidated cache for user %d (incl. deals/orders_history)", login)
            except Exception as e:
                logger.warning("Failed to invalidate user cache for %d: %s", login, e)
        # 清除 query_service 模块级内存缓存
        try:
            from .query_service import (
                _orders_opened_cache, _orders_opened_cache_lock,
                _orders_pending_cache, _orders_pending_cache_lock,
            )
            with _orders_opened_cache_lock:
                _orders_opened_cache.pop(login, None)
            with _orders_pending_cache_lock:
                _orders_pending_cache.pop(login, None)
        except Exception as e:
            logger.debug("Failed to clear memory cache for %d: %s", login, e)

    def _execute_with_retry(self, operation, *args, max_retries=None, **kwargs):
        """带重试的操作执行
        
        Args:
            operation: 要执行的操作函数
            max_retries: 最大重试次数（默认使用 self.MAX_RETRIES）
            *args, **kwargs: 操作函数的参数
            
        Returns:
            操作结果
            
        Raises:
            最后一次失败的异常
        """
        if max_retries is None:
            max_retries = self.MAX_RETRIES
        
        # 不可重试的错误关键词 - 这些是确定性错误，重试没有意义
        non_retryable_errors = [
            "not found",
            "not exist", 
            "invalid",
            "already closed",
            "insufficient",
            "trade is disabled",      # MT5 Error 10017: 账户交易被禁用
            "10017",                   # MT5 Error 10017
            "market is closed",        # MT5 Error 10018: 市场关闭
            "10018",                   # MT5 Error 10018
            "not enough money",        # MT5 Error 10019: 资金不足
            "10019",                   # MT5 Error 10019
            "only long positions allowed",   # MT5 Error 10042
            "only short positions allowed",  # MT5 Error 10043
            "only position closing allowed", # MT5 Error 10044
        ]
        
        def is_retryable(error: Exception) -> bool:
            """判断错误是否可以重试"""
            error_msg = str(error).lower()
            for keyword in non_retryable_errors:
                if keyword in error_msg:
                    return False
            return True
        
        last_error = None
        for attempt in range(max_retries + 1):
            try:
                return operation(*args, **kwargs)
            except Exception as e:
                last_error = e
                # 检查是否是不可重试的错误
                if not is_retryable(e):
                    logger.warning("Non-retryable error, skipping retries: %s", e)
                    break
                if attempt < max_retries:
                    logger.warning("Operation failed (attempt %d/%d): %s, retrying in %.2fs...",
                                   attempt + 1, max_retries + 1, e, self.RETRY_DELAY)
                    time.sleep(self.RETRY_DELAY)
                else:
                    logger.error("Operation failed after %d attempts: %s (type=%s)", 
                                max_retries + 1, e, type(e).__name__)
        
        raise last_error
    
    def BatchClosePositions(self, request, context):
        """批量平仓
        
        用于风控强平、批量平仓等场景
        支持并发处理多个持仓
        
        优化策略:
        1. 先用 PositionRequestByTickets 一次性批量获取所有仓位信息
        2. 然后并发执行平仓操作，避免每个仓位重复查询
        """
        start_time = time.time()
        
        if not request.positions:
            return pb.BatchClosePositionsResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="positions 列表为空",
                time_now=get_current_timestamp(),
            )
        
        position_ids = list(request.positions)
        logger.info("BatchClosePositions: user=%s count=%d positions=%s", 
                    request.login, len(position_ids), position_ids)
        
        # Step 1: 批量获取所有仓位信息（一次查询）
        positions_map: Dict[int, Any] = {}
        conn_wrapper = None
        try:
            conn_wrapper = self._pool.acquire(timeout=self.DEFAULT_TIMEOUT)
            api = conn_wrapper.api
            
            # 使用 PositionRequestByTickets 批量获取，比 N 次 PositionRequest 高效
            positions = api.PositionRequestByTickets(position_ids)
            
            if positions:
                for pos in positions:
                    positions_map[pos.Position] = pos
                    
            logger.info("BatchClosePositions: fetched %d/%d positions from MT5", 
                        len(positions_map), len(position_ids))
        except Exception as e:
            logger.error("BatchClosePositions: failed to fetch positions: %s", e)
            return pb.BatchClosePositionsResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"获取仓位信息失败: {e}",
                time_now=get_current_timestamp(),
            )
        finally:
            if conn_wrapper:
                self._pool.release(conn_wrapper)
        
        # Step 2: 并发执行平仓 - 使用预获取的仓位信息
        results = []
        success_count = 0
        failed_count = 0
        
        def close_single_position(position_id: int, position_info: Any):
            """平仓单个持仓 - 使用预获取的仓位信息"""
            # 保存持仓浮动盈亏作为 profit fallback
            position_profit = float(getattr(position_info, 'Profit', 0.0))
            
            def _do_close():
                conn_wrapper = None
                try:
                    conn_wrapper = self._pool.acquire(timeout=self.DEFAULT_TIMEOUT)
                    api = conn_wrapper.api
                    
                    # 确定平仓方向（反向操作）
                    close_type = mt5manager.MTOrder.EnOrderType.OP_SELL
                    if position_info.Action == mt5manager.MTPosition.EnPositionAction.POSITION_SELL:
                        close_type = mt5manager.MTOrder.EnOrderType.OP_BUY
                    
                    # 平仓数量 (全部平仓)，同时设置 VolumeExt 避免 MT5 返回 10014 Invalid volume
                    close_volume = position_info.Volume if position_info.Volume else int(position_info.VolumeExt / 10000)
                    close_volume_ext = position_info.VolumeExt if position_info.VolumeExt else close_volume * 10000
                    
                    # 创建平仓请求
                    # 注意: TA_STOPOUT_POSITION 是强平模式，需要特殊权限，可能返回 10013 Invalid request
                    # 目前使用 TA_DEALER_POS_EXECUTE（与 ClosePosition 一致）
                    deal_request = mt5manager.MTRequest(api)
                    deal_request.Action = mt5manager.MTRequest.EnTradeActions.TA_DEALER_POS_EXECUTE
                    deal_request.TypeFill = mt5manager.MTOrder.EnOrderFilling.ORDER_FILL_FOK
                    deal_request.TypeTime = mt5manager.MTOrder.EnOrderTime.ORDER_TIME_GTC
                    deal_request.Login = request.login
                    deal_request.Symbol = position_info.Symbol
                    deal_request.Type = close_type
                    deal_request.Volume = close_volume
                    deal_request.VolumeExt = close_volume_ext
                    deal_request.PriceOrder = 0
                    deal_request.Position = position_id
                    deal_request.Comment = f"BatchClose pos {position_id}"
                    
                    # 使用 DealerSink 异步接收结果
                    sink = DealerSink()
                    if not api.DealerSend(deal_request, sink):
                        error_msg = get_mt5_error_message(api)
                        raise Exception(f"DealerSend failed: {error_msg}")
                    
                    # 等待结果
                    if not sink.wait(timeout=self.DEFAULT_TIMEOUT):
                        raise Exception("平仓超时")
                    
                    # 10036 = 持仓已被 SL/TP 平仓，用户意图已实现，视为成功
                    # 10039 = 已有平仓单在执行中，视为成功
                    if sink.retcode in (10036, 10039):
                        logger.info("BatchClose pos=%s retcode=%s (closing/closed), treating as success", position_id, sink.retcode)
                        return pb.BatchClosePositionsResponse.CloseResult(
                            position=position_id,
                            success=True,
                            error="",
                            profit=position_profit,
                        )
                    
                    if sink.exception:
                        raise sink.exception
                    
                    # 查询 deal 获取 profit
                    profit = 0.0
                    deal_found = False

                    # 方式1: DealID 非零时，直接按 ticket 查单条 deal
                    if sink.deal_id:
                        try:
                            deal = api.DealRequest(sink.deal_id)
                            if deal is not False and deal:
                                profit = float(getattr(deal, 'Profit', 0.0))
                                deal_found = True
                                logger.info("BatchClose DealRequest(ticket) 成功: pos=%s deal_id=%s profit=%s",
                                           position_id, sink.deal_id, profit)
                        except Exception as e:
                            logger.warning("BatchClose DealRequest(ticket) 异常: pos=%s deal_id=%s err=%s",
                                          position_id, sink.deal_id, e)

                    # 方式2: 按 login+时间范围查询，匹配 order_id (单次尝试)
                    if not deal_found and sink.order:
                        try:
                            recent_from = int(time.time()) - 120
                            recent_to = int(time.time()) + 60
                            deals = api.DealRequest(request.login, recent_from, recent_to)
                            if deals is not False and deals:
                                for d in deals:
                                    if int(getattr(d, 'Order', 0)) == sink.order and int(getattr(d, 'Entry', -1)) == 1:
                                        profit = float(getattr(d, 'Profit', 0.0))
                                        deal_found = True
                                        break
                        except Exception as e:
                            logger.warning("BatchClose DealRequest(range) err: pos=%s %s", position_id, e)

                    # 方式3: deal 查不到时，用持仓浮动盈亏
                    if not deal_found:
                        profit = position_profit
                        logger.warning("BatchClose deal 未找到，使用持仓浮动盈亏: pos=%s profit=%s", position_id, profit)

                    return pb.BatchClosePositionsResponse.CloseResult(
                        position=position_id,
                        success=True,
                        error="",
                        profit=profit,
                    )
                    
                finally:
                    if conn_wrapper:
                        self._pool.release(conn_wrapper)
            
            try:
                return self._execute_with_retry(_do_close)
            except Exception as e:
                logger.warning("Close position %s failed: %s", position_id, e)
                return pb.BatchClosePositionsResponse.CloseResult(
                    position=position_id,
                    success=False,
                    error=str(e),
                    profit=0.0,
                )
        
        # 构建任务：只处理查询到的仓位，未找到的直接返回失败
        futures = {}
        for pos_id in position_ids:
            if pos_id in positions_map:
                future = self.executor.submit(
                    close_single_position, pos_id, positions_map[pos_id]
                )
                futures[future] = pos_id
            else:
                # 仓位未找到，直接记录失败
                results.append(pb.BatchClosePositionsResponse.CloseResult(
                    position=pos_id,
                    success=False,
                    error=f"Position {pos_id} not found",
                    profit=0.0,
                ))
                failed_count += 1
        
        # 收集并发执行结果
        for future in as_completed(futures):
            result = future.result()
            results.append(result)
            if result.success:
                success_count += 1
            else:
                failed_count += 1
        
        elapsed = time.time() - start_time
        logger.info("BatchClosePositions completed: success=%d failed=%d elapsed=%.3fs",
                    success_count, failed_count, elapsed)
        
        # 失效用户缓存
        if success_count > 0 and request.login:
            self._invalidate_user_cache(request.login)
        
        result = pb.BatchClosePositionsResponse.Result(
            results=results,
        )
        
        return pb.BatchClosePositionsResponse(
            ret_code=SUCCESS,
            ret_msg=f"批量平仓完成: 成功{success_count}, 失败{failed_count}",
            time_now=get_current_timestamp(),
            result=result,
        )
    
    def CopyTrade(self, request, context):
        """跟随开平仓（跟单交易）
        
        根据主账户的订单/持仓，在跟随账户上执行相同操作
        支持比例跟单（volume * ratio）
        
        注: 
        - master_position: 主账户的持仓 ticket，用于获取交易信息
        - direction: "same" 同向跟单, "reverse" 反向跟单
        - volume_multiplier: 交易量倍数 (0.5 = 50%, 2.0 = 200%)
        """
        start_time = time.time()
        
        if not request.follower_logins:
            return pb.CopyTradeResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="follower_logins 列表为空",
                time_now=get_current_timestamp(),
                results=[],
            )
        
        # 1. 获取主账户的持仓信息（如果提供了 master_position）
        master_volume = 0.01  # 默认最小交易量
        master_type = mt5manager.MTOrder.EnOrderType.OP_BUY  # 默认买入
        master_symbol = request.symbol
        
        if request.master_position > 0:
            # 从主账户持仓获取信息 - 单独获取连接
            conn_wrapper = None
            try:
                conn_wrapper = self._pool.acquire(timeout=self.DEFAULT_TIMEOUT)
                api = conn_wrapper.api
                positions = api.PositionRequest(request.master_login)
                for pos in (positions or []):
                    if pos.Position == request.master_position:
                        master_symbol = pos.Symbol
                        master_volume = pos.VolumeExt / 100000000.0  # VolumeExt 精度
                        # 确定主账户方向
                        if pos.Action == mt5manager.MTPosition.EnPositionAction.POSITION_SELL:
                            master_type = mt5manager.MTOrder.EnOrderType.OP_SELL
                        else:
                            master_type = mt5manager.MTOrder.EnOrderType.OP_BUY
                        break
            except Exception as e:
                logger.warning("Failed to get master position %s: %s", request.master_position, e)
            finally:
                if conn_wrapper:
                    self._pool.release(conn_wrapper)
        
        # 2. 计算跟随账户的交易方向
        if request.direction == "reverse":
            # 反向跟单
            if master_type == mt5manager.MTOrder.EnOrderType.OP_BUY:
                follower_type = mt5manager.MTOrder.EnOrderType.OP_SELL
            else:
                follower_type = mt5manager.MTOrder.EnOrderType.OP_BUY
        else:
            # 同向跟单
            follower_type = master_type
        
        # 3. 计算跟随账户的交易量
        follower_volume = master_volume * request.volume_multiplier
        follower_volume_int = int(follower_volume * 10000)  # 转换为 MT5 Volume 单位
        if follower_volume_int < 100:  # 最小 0.01 lot = 100
            follower_volume_int = 100
        
        logger.info("CopyTrade: master=%s position=%s followers=%d symbol=%s master_vol=%.2f multiplier=%.2f follower_vol=%d direction=%s",
                    request.master_login, request.master_position, len(request.follower_logins),
                    master_symbol, master_volume, request.volume_multiplier, follower_volume_int, request.direction)
        
        results = []
        success_count = 0
        failed_count = 0
        
        # 并发处理每个跟随账户 - 每个账户使用独立连接
        def execute_follower_trade(follower_login: int):
            """在跟随账户上执行交易 - 使用独立连接，带重试"""
            
            def _do_trade():
                conn_wrapper = None
                try:
                    # 从连接池获取独立连接（带超时）
                    conn_wrapper = self._pool.acquire(timeout=self.DEFAULT_TIMEOUT)
                    follower_api = conn_wrapper.api
                    
                    # 创建交易请求
                    deal_request = mt5manager.MTRequest(follower_api)
                    deal_request.Login = follower_login
                    deal_request.Symbol = master_symbol
                    deal_request.Action = mt5manager.MTRequest.EnTradeActions.TA_DEALER_POS_EXECUTE
                    deal_request.TypeFill = mt5manager.MTOrder.EnOrderFilling.ORDER_FILL_FOK
                    deal_request.TypeTime = mt5manager.MTOrder.EnOrderTime.ORDER_TIME_GTC
                    deal_request.Type = follower_type
                    deal_request.Volume = follower_volume_int
                    deal_request.PriceOrder = 0  # 市价
                    deal_request.Comment = f"Copy from {request.master_login}"
                    
                    logger.info("CopyTrade DealerSend: follower=%s symbol=%s type=%s volume=%d",
                               follower_login, master_symbol, follower_type, follower_volume_int)
                    
                    # 使用 DealerSink 异步接收结果
                    sink = DealerSink()
                    if not follower_api.DealerSend(deal_request, sink):
                        error_msg = get_mt5_error_message(follower_api)
                        raise Exception(f"DealerSend failed: {error_msg}")
                    
                    # 等待结果
                    if not sink.wait(timeout=self.DEFAULT_TIMEOUT):
                        raise Exception("Copy trade timeout")
                    
                    if sink.exception:
                        raise sink.exception
                    
                    return pb.CopyTradeResponse.CopyResult(
                        follower_login=follower_login,
                        order_id=sink.orderId,
                        success=True,
                        error="",
                    )
                    
                finally:
                    # 释放连接回连接池
                    if conn_wrapper:
                        self._pool.release(conn_wrapper)
            
            # 带重试的执行
            try:
                return self._execute_with_retry(_do_trade)
            except Exception as e:
                logger.error("Copy trade to follower %s failed: symbol=%s type=%s volume=%d error=%s", 
                             follower_login, master_symbol, follower_type, follower_volume_int, e)
                return pb.CopyTradeResponse.CopyResult(
                    follower_login=follower_login,
                    order_id=0,
                    success=False,
                    error=str(e),
                )
        
        # 使用线程池并发处理
        futures = {
            self.executor.submit(execute_follower_trade, login): login
            for login in request.follower_logins
        }
        
        for future in as_completed(futures):
            result = future.result()
            results.append(result)
            if result.success:
                success_count += 1
            else:
                failed_count += 1
        
        elapsed = time.time() - start_time
        logger.info("CopyTrade completed: success=%d failed=%d elapsed=%.3fs",
                    success_count, failed_count, elapsed)
        
        # 失效所有成功跟单的 follower 用户缓存
        if success_count > 0:
            for r in results:
                if r.success:
                    self._invalidate_user_cache(r.follower_login)
        
        result = pb.CopyTradeResponse.Result(
            results=results,
        )
        
        return pb.CopyTradeResponse(
            ret_code=SUCCESS,
            ret_msg=f"跟单完成: 成功{success_count}, 失败{failed_count}",
            time_now=get_current_timestamp(),
            result=result,
        )
    
    def BatchSendOrders(self, request, context):
        """批量下单
        
        支持批量创建订单，并发处理，带超时重试
        """
        start_time = time.time()
        
        if not request.orders:
            return pb.BatchSendOrdersResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="orders 列表为空",
                time_now=get_current_timestamp(),
            )
        
        logger.info("BatchSendOrders: count=%d", len(request.orders))
        
        results = []
        success_count = 0
        failed_count = 0
        
        # 并发处理每个订单 - 每个订单获取独立连接
        def send_single_order(order_req):
            """发送单个订单 - 使用独立连接，带重试"""
            
            def _do_send():
                conn_wrapper = None
                try:
                    # 从连接池获取独立连接（带超时）
                    conn_wrapper = self._pool.acquire(timeout=self.DEFAULT_TIMEOUT)
                    api = conn_wrapper.api
                    
                    # 创建订单请求
                    deal_request = mt5manager.MTRequest(api)
                    deal_request.Login = order_req.login
                    deal_request.Symbol = order_req.symbol
                    deal_request.Action = mt5manager.MTRequest.EnTradeActions.TA_DEALER_POS_EXECUTE
                    deal_request.TypeFill = mt5manager.MTOrder.EnOrderFilling.ORDER_FILL_FOK
                    deal_request.TypeTime = mt5manager.MTOrder.EnOrderTime.ORDER_TIME_GTC
                    
                    # 解析订单类型
                    try:
                        deal_request.Type = resolve_order_type(order_req.type)
                    except ValueError:
                        deal_request.Type = mt5manager.MTOrder.EnOrderType.OP_BUY
                    
                    deal_request.Volume = int(order_req.volume * 10000)  # 0.01 lot = 100
                    
                    if order_req.price > 0:
                        deal_request.PriceOrder = order_req.price
                    if order_req.sl > 0:
                        deal_request.PriceSL = order_req.sl
                    if order_req.tp > 0:
                        deal_request.PriceTP = order_req.tp
                    if order_req.comment:
                        deal_request.Comment = order_req.comment
                    
                    # 使用 DealerSink 异步接收结果
                    sink = DealerSink()
                    if not api.DealerSend(deal_request, sink):
                        error_msg = get_mt5_error_message(api)
                        raise Exception(f"DealerSend failed: {error_msg}")
                    
                    # 等待结果
                    if not sink.wait(timeout=self.DEFAULT_TIMEOUT):
                        raise Exception("下单超时")
                    
                    if sink.exception:
                        raise sink.exception
                    
                    return pb.BatchSendOrdersResponse.OrderResult(
                        order_id=sink.orderId,
                        success=True,
                        error="",
                    )
                    
                finally:
                    if conn_wrapper:
                        self._pool.release(conn_wrapper)
            
            # 带重试的执行
            try:
                return self._execute_with_retry(_do_send)
            except Exception as e:
                logger.error("Send order for user %s failed after retries: %s", 
                             order_req.login, e)
                return pb.BatchSendOrdersResponse.OrderResult(
                    order_id=0,
                    success=False,
                    error=str(e),
                )
        
        # 使用线程池并发处理
        futures = {
            self.executor.submit(send_single_order, order): order
            for order in request.orders
        }
        
        for future in as_completed(futures):
            result = future.result()
            results.append(result)
            if result.success:
                success_count += 1
            else:
                failed_count += 1
        
        elapsed = time.time() - start_time
        logger.info("BatchSendOrders completed: success=%d failed=%d elapsed=%.3fs",
                    success_count, failed_count, elapsed)
        
        # 失效所有相关用户缓存
        if success_count > 0:
            invalidated_logins = set()
            for order in request.orders:
                if order.login and order.login not in invalidated_logins:
                    self._invalidate_user_cache(order.login)
                    invalidated_logins.add(order.login)
        
        result = pb.BatchSendOrdersResponse.Result(
            results=results,
        )
        
        return pb.BatchSendOrdersResponse(
            ret_code=SUCCESS,
            ret_msg=f"批量下单完成: 成功{success_count}, 失败{failed_count}",
            time_now=get_current_timestamp(),
            result=result,
        )
    
    def BatchDeleteOrders(self, request, context):
        """批量删除挂单
        
        并发处理，带超时重试
        """
        start_time = time.time()
        
        if not request.order_ids:
            return pb.BatchDeleteOrdersResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="order_ids 列表为空",
                time_now=get_current_timestamp(),
            )
        
        logger.info("BatchDeleteOrders: count=%d", len(request.order_ids))
        
        results = []
        success_count = 0
        failed_count = 0
        
        # 并发处理每个订单 - 每个订单获取独立连接
        def delete_single_order(order_id: int):
            """删除单个订单 - 使用独立连接，带重试"""
            
            def _do_delete():
                conn_wrapper = None
                try:
                    # 从连接池获取独立连接（带超时）
                    conn_wrapper = self._pool.acquire(timeout=self.DEFAULT_TIMEOUT)
                    api = conn_wrapper.api
                    
                    if not api.OrderDelete(order_id):
                        error_msg = get_mt5_error_message(api)
                        # "Not found" 表示订单已不存在，视为撤单成功
                        if error_msg == "Not found":
                            logger.warning("BatchDeleteOrders order_id=%s already gone (Not found), treating as success", order_id)
                        else:
                            raise Exception(f"OrderDelete failed: {error_msg}")
                    
                    return pb.BatchDeleteOrdersResponse.DeleteResult(
                        order_id=order_id,
                        success=True,
                        error="",
                    )
                    
                finally:
                    if conn_wrapper:
                        self._pool.release(conn_wrapper)
            
            # 带重试的执行
            try:
                return self._execute_with_retry(_do_delete)
            except Exception as e:
                logger.error("Delete order %s failed after retries: %s", 
                             order_id, e)
                return pb.BatchDeleteOrdersResponse.DeleteResult(
                    order_id=order_id,
                    success=False,
                    error=str(e),
                )
        
        # 使用线程池并发处理
        futures = {
            self.executor.submit(delete_single_order, order_id): order_id
            for order_id in request.order_ids
        }
        
        for future in as_completed(futures):
            result = future.result()
            results.append(result)
            if result.success:
                success_count += 1
            else:
                failed_count += 1
        
        elapsed = time.time() - start_time
        logger.info("BatchDeleteOrders completed: success=%d failed=%d elapsed=%.3fs",
                    success_count, failed_count, elapsed)
        
        # 失效用户缓存
        if success_count > 0 and getattr(request, 'login', 0):
            self._invalidate_user_cache(request.login)
        
        result = pb.BatchDeleteOrdersResponse.Result(
            results=results,
        )
        
        return pb.BatchDeleteOrdersResponse(
            ret_code=SUCCESS,
            ret_msg=f"批量删除完成: 成功{success_count}, 失败{failed_count}",
            time_now=get_current_timestamp(),
            result=result,
        )
