"""MT5 交易服务

处理交易相关操作:
- SendOrder: 下单
- ClosePosition: 平仓
- DeleteOrder: 删除订单
- RequestConfirm: 确认请求
- RequestSend: 发送请求

特点:
- 独立连接池（高并发配置）
- 使用 PUMP_MODE_ORDERS（支持回调）
- 高优先级处理
"""
import logging
import time
import threading
import uuid
from typing import Optional

import MT5Manager as mt5manager
import pb2 as pb
from pb2 import mt5_service_pb2_grpc as rpc

from .base_service import BaseService, with_pool_connection
from connection_pool import MT5ConnectionPool
from mt5_utils import (
    SUCCESS, ERROR_INVALID_PARAM, ERROR_TIMEOUT, ERROR_GENERIC, ERROR_NOT_FOUND,
    GOOD_RET_CODES,
    get_current_timestamp, get_mt5_error_code, get_mt5_error_message,
    mt5_error, resolve_order_type, get_mt5_retcode_desc, build_mt_request
)
from mt5_timeout import mt5_call_with_timeout, MT5TimeoutError
from cache import RedisCache, CacheKeys

logger = logging.getLogger(__name__)


class DealerSink:
    """MT5 Dealer 异步回调处理器
    
    回调顺序：
    1. OnDealerAnswer - 收到订单号（先触发）
    2. OnDealerResult - 收到执行结果（后触发）
    """
    INTERNAL_TIMEOUT = 60
    
    def __init__(self):
        self.orderId = 0
        self.order = 0
        self.deal_id = 0
        self.retcode = 0
        self.price = 0.0
        self.event = threading.Event()
        self._internal = threading.Event()
        self.exception = None
        self._start_time = time.time()

    def OnDealerResult(self, result: mt5manager.MTConfirm):
        elapsed = time.time() - self._start_time
        logger.info("Dealer result: retcode=%s success=%s deal_id=%s elapsed=%.3fs", 
                    result.Retcode, result.Retcode in GOOD_RET_CODES, 
                    getattr(result, "DealID", 0), elapsed)
        self.retcode = result.Retcode
        self.price = getattr(result, "Price", 0.0)
        self.deal_id = getattr(result, "DealID", 0)
        if result.Retcode in GOOD_RET_CODES:
            self._internal.set()
            return
        desc = get_mt5_retcode_desc(result.Retcode)
        self.exception = Exception(f"MT5 Error {result.Retcode}: {desc}")
        self._internal.set()

    def OnDealerAnswer(self, request: mt5manager.MTRequest):
        self.orderId = request.Order
        self.order = request.Order
        elapsed = time.time() - self._start_time
        logger.info("Dealer answer position=%s order=%s elapsed=%.3fs", 
                    request.Position, request.Order, elapsed)
        if not self._internal.wait(timeout=self.INTERNAL_TIMEOUT):
            logger.error("DealerSink internal timeout waiting for OnDealerResult")
            self.exception = Exception("Internal timeout waiting for dealer result")
        self.event.set()

    def wait(self, timeout=20):
        result = self.event.wait(timeout=timeout)
        if not result:
            elapsed = time.time() - self._start_time
            logger.warning("DealerSink wait timeout after %.3fs", elapsed)
        return result


class TradeService(BaseService, rpc.MT5ManagerServicer):
    """MT5 交易服务
    
    包含的方法:
    - SendOrder: 下单（市价单/挂单）
    - ClosePosition: 平仓
    - DeleteOrder: 删除挂单
    - RequestConfirm: 确认交易请求
    - RequestSend: 发送交易请求
    """
    
    # 服务包含的方法列表 (根据 SERVICE_SPLIT_ARCHITECTURE.md 文档)
    METHODS = [
        # 基础交易
        "SendOrder",
        "ClosePosition",
        "DeleteOrder",
        "UpdateOrder",
        # 资金操作
        "Deposit",
        "Withdraw",
        "CreditDeposit",
        "CreditWithdraw",
        # Dealer 请求
        "RequestFirst",
        "RequestLock",
        "RequestConfirm",
        "RequestSend",
    ]
    
    def __init__(self, pool: MT5ConnectionPool, cache: Optional[RedisCache] = None):
        super().__init__(pool)
        self._cache = cache
        cache_status = "enabled" if cache and cache.enabled else "disabled"
        logger.info("TradeService initialized with %d methods, cache=%s", len(self.METHODS), cache_status)
    
    def _timeout_error_response(self, method_name: str, error_msg: str):
        """生成超时错误响应"""
        response_map = {
            "SendOrder": lambda: pb.SendOrderResponse(
                ret_code=ERROR_TIMEOUT, ret_msg=f"连接池超时: {error_msg}",
                time_now=get_current_timestamp(), result=pb.SendOrderResponse.Result(),
            ),
            "ClosePosition": lambda: pb.ClosePositionResponse(
                ret_code=ERROR_TIMEOUT, ret_msg=f"连接池超时: {error_msg}",
                time_now=get_current_timestamp(), result=pb.ClosePositionResponse.Result(),
            ),
            "DeleteOrder": lambda: pb.DeleteOrderResponse(
                ret_code=ERROR_TIMEOUT, ret_msg=f"连接池超时: {error_msg}",
                time_now=get_current_timestamp(),
            ),
            "UpdateOrder": lambda: pb.UpdateOrderResponse(
                ret_code=ERROR_TIMEOUT, ret_msg=f"连接池超时: {error_msg}",
                time_now=get_current_timestamp(),
            ),
            "Deposit": lambda: pb.DepositResponse(
                ret_code=ERROR_TIMEOUT, ret_msg=f"连接池超时: {error_msg}",
                time_now=get_current_timestamp(), result=pb.AccountDetail(),
            ),
            "Withdraw": lambda: pb.WithdrawResponse(
                ret_code=ERROR_TIMEOUT, ret_msg=f"连接池超时: {error_msg}",
                time_now=get_current_timestamp(), result=pb.AccountDetail(),
            ),
            "CreditDeposit": lambda: pb.CreditDepositResponse(
                ret_code=ERROR_TIMEOUT, ret_msg=f"连接池超时: {error_msg}",
                time_now=get_current_timestamp(), result=pb.AccountDetail(),
            ),
            "CreditWithdraw": lambda: pb.CreditWithdrawResponse(
                ret_code=ERROR_TIMEOUT, ret_msg=f"连接池超时: {error_msg}",
                time_now=get_current_timestamp(), result=pb.AccountDetail(),
            ),
            "RequestFirst": lambda: pb.RequestFirstResponse(
                ret_code=ERROR_TIMEOUT, ret_msg=f"连接池超时: {error_msg}",
                time_now=get_current_timestamp(), result=pb.MTRequest(),
            ),
            "RequestLock": lambda: pb.RequestLockResponse(
                ret_code=ERROR_TIMEOUT, ret_msg=f"连接池超时: {error_msg}",
                time_now=get_current_timestamp(), result=pb.MTRequest(),
            ),
            "RequestConfirm": lambda: pb.RequestConfirmResponse(
                ret_code=ERROR_TIMEOUT, ret_msg=f"连接池超时: {error_msg}",
                time_now=get_current_timestamp(),
            ),
            "RequestSend": lambda: pb.RequestSendResponse(
                ret_code=ERROR_TIMEOUT, ret_msg=f"连接池超时: {error_msg}",
                time_now=get_current_timestamp(), result=pb.DealerResponse(),
            ),
        }
        if method_name not in response_map:
            raise ValueError(f"Unknown method: {method_name}")
        return response_map[method_name]()
    
    def _unknown_error_response(self, method_name: str, error_msg: str):
        """生成未知错误响应"""
        response_map = {
            "SendOrder": lambda: pb.SendOrderResponse(
                ret_code=ERROR_GENERIC, ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(), result=pb.SendOrderResponse.Result(),
            ),
            "ClosePosition": lambda: pb.ClosePositionResponse(
                ret_code=ERROR_GENERIC, ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(), result=pb.ClosePositionResponse.Result(),
            ),
            "DeleteOrder": lambda: pb.DeleteOrderResponse(
                ret_code=ERROR_GENERIC, ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(),
            ),
            "UpdateOrder": lambda: pb.UpdateOrderResponse(
                ret_code=ERROR_GENERIC, ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(),
            ),
            "Deposit": lambda: pb.DepositResponse(
                ret_code=ERROR_GENERIC, ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(), result=pb.AccountDetail(),
            ),
            "Withdraw": lambda: pb.WithdrawResponse(
                ret_code=ERROR_GENERIC, ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(), result=pb.AccountDetail(),
            ),
            "CreditDeposit": lambda: pb.CreditDepositResponse(
                ret_code=ERROR_GENERIC, ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(), result=pb.AccountDetail(),
            ),
            "CreditWithdraw": lambda: pb.CreditWithdrawResponse(
                ret_code=ERROR_GENERIC, ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(), result=pb.AccountDetail(),
            ),
            "RequestFirst": lambda: pb.RequestFirstResponse(
                ret_code=ERROR_GENERIC, ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(), result=pb.MTRequest(),
            ),
            "RequestLock": lambda: pb.RequestLockResponse(
                ret_code=ERROR_GENERIC, ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(), result=pb.MTRequest(),
            ),
            "RequestConfirm": lambda: pb.RequestConfirmResponse(
                ret_code=ERROR_GENERIC, ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(),
            ),
            "RequestSend": lambda: pb.RequestSendResponse(
                ret_code=ERROR_GENERIC, ret_msg=f"系统异常: {error_msg}",
                time_now=get_current_timestamp(), result=pb.DealerResponse(),
            ),
        }
        if method_name not in response_map:
            raise ValueError(f"Unknown method: {method_name}")
        return response_map[method_name]()
    
    # ========== 辅助方法 ==========
    
    def _invalidate_user_cache(self, login: int):
        """失效用户相关缓存（交易后调用）
        
        清除：user, account, orders(Opened), orders(PendingOnly), positions, deals(today), orders_history(today)
        确保下单/平仓/改单/撤单后立即查询能拿到最新数据。
        """
        import datetime
        if self._cache and self._cache.enabled:
            try:
                self._cache.delete(CacheKeys.user(login))
                self._cache.delete(CacheKeys.account(login))
                self._cache.delete(CacheKeys.orders(login, "Opened"))
                self._cache.delete(CacheKeys.orders(login, "PendingOnly"))
                self._cache.delete(CacheKeys.positions(login))
                # 清除 deals 和 orders_history 今日缓存，确保平仓后 GetDeals 能返回最新 deal
                today_str = datetime.datetime.utcfromtimestamp(time.time()).strftime("%Y%m%d")
                self._cache.delete(CacheKeys.deals_daily(login, today_str))
                self._cache.delete(CacheKeys.orders_history_daily(login, today_str))
                logger.debug("Invalidated cache for user %d (user/account/orders/positions/deals/orders_history)", login)
            except Exception as e:
                logger.warning("Failed to invalidate user cache for %d: %s", login, e)
    
    def _check_deal_exists_by_comment(self, api, login: int, comment: str, deal_action: int):
        """检查是否已存在相同 comment 的交易（幂等性检查）
        
        Args:
            api: MT5 API 实例
            login: 用户登录ID
            comment: 交易备注（用作幂等键）
            deal_action: 交易类型 (DEAL_BALANCE / DEAL_CREDIT)
            
        Returns:
            如果已存在返回 deal_id，检查超时返回 -1，否则返回 None
        """
        if not comment:
            return None
        
        try:
            import time as time_module
            to_time = int(time_module.time())
            from_time = to_time - 3600
            
            deals = mt5_call_with_timeout(
                lambda: api.DealRequest(login, from_time, to_time),
                timeout=5,
                operation="DealRequest(idempotency_check)"
            )
            
            if not deals:
                return None
            
            for deal in deals:
                if deal.Comment == comment and deal.Action == deal_action:
                    logger.warning(
                        "[IDEMPOTENT] Found existing deal: login=%s comment=%s deal_id=%s",
                        login, comment, deal.Deal
                    )
                    return deal.Deal
            
            return None
            
        except MT5TimeoutError:
            self._mark_conn_poisoned("timeout")
            logger.error("[IDEMPOTENT] Check timeout: login=%s comment=%s", login, comment)
            return -1
        except Exception as e:
            logger.warning("[IDEMPOTENT] Check failed: login=%s comment=%s err=%s", login, comment, e)
            return None
    
    # ========== 基础交易方法 ==========
    
    @with_pool_connection
    def SendOrder(self, request, context):
        """下单（市价单/挂单）"""
        
        logger.info("SendOrder request login=%s symbol=%s volume=%s type=%s expiration=%s",
                    request.login, request.symbol, request.volume, request.type, 
                    getattr(request, 'expiration', ''))
        
        if not request.login or not request.symbol or request.volume <= 0:
            return pb.SendOrderResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="Login/Symbol/Volume 参数无效",
                time_now=get_current_timestamp(),
                result=pb.SendOrderResponse.Result(),
            )
        
        api = self.api
        order = mt5manager.MTRequest(api)
        
        # 根据订单类型设置不同的 Action 和 TypeFill
        order_type_lower = (request.type or "").strip().lower()
        if order_type_lower in ("buy", "sell"):
            order.Action = mt5manager.MTRequest.EnTradeActions.TA_DEALER_POS_EXECUTE
            order.TypeFill = mt5manager.MTOrder.EnOrderFilling.ORDER_FILL_FOK
        else:
            order.Action = mt5manager.MTRequest.EnTradeActions.TA_DEALER_ORD_PENDING
            order.TypeFill = mt5manager.MTOrder.EnOrderFilling.ORDER_FILL_RETURN
        
        # 处理过期时间
        expiration_ts = 0
        if hasattr(request, 'expiration') and request.expiration:
            try:
                from datetime import datetime
                # 支持 ISO 8601 格式: 2026-02-06T00:09:00Z 或 2026-02-06T00:09:00
                exp_str = request.expiration.replace('Z', '+00:00')
                if '+' in exp_str or exp_str.endswith('Z'):
                    dt = datetime.fromisoformat(exp_str)
                else:
                    dt = datetime.fromisoformat(exp_str)
                expiration_ts = int(dt.timestamp())
                logger.info("SendOrder parsed expiration: %s -> %d", request.expiration, expiration_ts)
            except Exception as e:
                logger.warning("SendOrder failed to parse expiration '%s': %s", request.expiration, e)
        
        # 设置 TypeTime 和 TimeExpiration
        if expiration_ts > 0:
            order.TypeTime = mt5manager.MTOrder.EnOrderTime.ORDER_TIME_SPECIFIED
            order.TimeExpiration = expiration_ts
            logger.info("SendOrder set TypeTime=SPECIFIED, TimeExpiration=%d", expiration_ts)
        else:
            order.TypeTime = mt5manager.MTOrder.EnOrderTime.ORDER_TIME_GTC
        
        order.Login = request.login
        order.Symbol = request.symbol
        order.Volume = int(request.volume * 10000)
        
        try:
            order.Type = resolve_order_type(request.type)
        except ValueError as err:
            return pb.SendOrderResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg=str(err),
                time_now=get_current_timestamp(),
                result=pb.SendOrderResponse.Result(),
            )
        
        order.PriceOrder = request.price
        order.PriceSL = request.sl
        order.PriceTP = request.tp
        if request.comment:
            order.Comment = request.comment
        
        sink = DealerSink()
        if not api.DealerSend(order, sink):
            error = mt5_error()
            logger.error("SendOrder DealerSend failed login=%s symbol=%s volume=%s type=%s err=%s",
                        request.login, request.symbol, request.volume, request.type, error)
            return pb.SendOrderResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"发送失败: {error}",
                time_now=get_current_timestamp(),
                result=pb.SendOrderResponse.Result(),
            )
        
        if not sink.wait(timeout=20):
            logger.error("SendOrder timeout login=%s symbol=%s volume=%s type=%s",
                        request.login, request.symbol, request.volume, request.type)
            return pb.SendOrderResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg="下单超时，请稍后重试",
                time_now=get_current_timestamp(),
                result=pb.SendOrderResponse.Result(),
            )
        
        if sink.exception:
            retcode = sink.retcode if sink.retcode else ERROR_GENERIC
            logger.error("SendOrder dealer sink exception login=%s symbol=%s volume=%s type=%s retcode=%s err=%s",
                        request.login, request.symbol, request.volume, request.type, retcode, sink.exception)
            return pb.SendOrderResponse(
                ret_code=retcode,
                ret_msg=str(sink.exception),
                time_now=get_current_timestamp(),
                result=pb.SendOrderResponse.Result(),
            )
        
        logger.info("SendOrder success login=%s order=%s", request.login, sink.orderId)
        self._invalidate_user_cache(request.login)
        return pb.SendOrderResponse(
            ret_code=SUCCESS,
            ret_msg="send order success",
            time_now=get_current_timestamp(),
            result=pb.SendOrderResponse.Result(order_id=sink.orderId),
        )
    
    @with_pool_connection
    def ClosePosition(self, request, context):
        """平仓指定持仓"""
        trace_id = uuid.uuid4().hex[:8]
        step = 0

        def _log(level, msg, *args):
            nonlocal step
            step += 1
            prefix = f"[平仓追踪={trace_id}][步骤{step:02d}] "
            getattr(logger, level)(prefix + msg, *args)

        _log("info", "收到平仓请求: login=%s position=%s volume=%s",
             request.login, request.position, request.volume)

        if not request.login or request.login <= 0:
            _log("warning", "参数校验失败: login 无效, login=%s", request.login)
            return pb.ClosePositionResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="Login ID 必须提供",
                time_now=get_current_timestamp(),
                result=pb.ClosePositionResponse.Result()
            )
        if not request.position or request.position <= 0:
            _log("warning", "参数校验失败: position 无效, position=%s", request.position)
            return pb.ClosePositionResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="Position ticket 必须提供",
                time_now=get_current_timestamp(),
                result=pb.ClosePositionResponse.Result()
            )

        api = self.api
        _log("info", "参数校验通过, 准备查询持仓")

        # 获取目标持仓 — 按 ticket 精确查询，避免遍历全部持仓
        try:
            positions = mt5_call_with_timeout(
                lambda: api.PositionRequestByTickets([request.position]),
                timeout=30,
                operation="PositionRequestByTickets",
            )
        except MT5TimeoutError as e:
            self._mark_conn_poisoned(e.operation)
            _log("error", "查询持仓超时: login=%s position=%s 错误=%s",
                 request.login, request.position, e)
            return pb.ClosePositionResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg=f"MT5 API 超时: {e}",
                time_now=get_current_timestamp(),
                result=pb.ClosePositionResponse.Result()
            )
        _log("info", "持仓查询完成: 返回数量=%s", len(positions) if positions else 0)

        target_position = None
        for pos in (positions or []):
            if pos.Position == request.position:
                target_position = pos
                break

        if not target_position:
            _log("warning", "目标持仓不存在: position=%s", request.position)
            return pb.ClosePositionResponse(
                ret_code=ERROR_NOT_FOUND,
                ret_msg=f"持仓 {request.position} 不存在",
                time_now=get_current_timestamp(),
                result=pb.ClosePositionResponse.Result()
            )

        _log("info", "找到目标持仓: symbol=%s action=%s volume_ext=%s profit=%s swap=%s",
             target_position.Symbol, target_position.Action, target_position.VolumeExt,
             getattr(target_position, 'Profit', 0.0), getattr(target_position, 'Storage', 0.0))

        # 保存持仓当前浮动盈亏，作为平仓 profit 的 fallback
        # （deal 可能不会立即写入历史数据库，DealRequest 查不到）
        position_profit = float(getattr(target_position, 'Profit', 0.0))

        # 确定平仓方向（反向操作）
        close_type = mt5manager.MTOrder.EnOrderType.OP_SELL
        if target_position.Action == mt5manager.MTPosition.EnPositionAction.POSITION_SELL:
            close_type = mt5manager.MTOrder.EnOrderType.OP_BUY

        # 平仓数量
        # MT5 平仓需同时设置 Volume (10000 scale) 和 VolumeExt (100M scale)
        # 否则 MT5 Server 在验证 Position 时会因 VolumeExt=0 返回 10014 Invalid volume
        if request.volume > 0:
            close_volume = int(request.volume * 10000)
            close_volume_ext = int(round(request.volume * 100000000))
        else:
            # 全部平仓：直接使用持仓的原始 Volume/VolumeExt 字段，避免整除精度损失
            close_volume = target_position.Volume if target_position.Volume else int(target_position.VolumeExt / 10000)
            close_volume_ext = target_position.VolumeExt if target_position.VolumeExt else close_volume * 10000

        _log("info", "平仓参数确定: 方向=%s 数量=%s 数量ext=%s", close_type, close_volume, close_volume_ext)

        # 创建平仓请求
        order = mt5manager.MTRequest(api)
        order.Action = mt5manager.MTRequest.EnTradeActions.TA_DEALER_POS_EXECUTE
        order.TypeFill = mt5manager.MTOrder.EnOrderFilling.ORDER_FILL_FOK
        order.TypeTime = mt5manager.MTOrder.EnOrderTime.ORDER_TIME_GTC
        order.Login = request.login
        order.Symbol = target_position.Symbol
        order.Type = close_type
        order.Volume = close_volume
        order.VolumeExt = close_volume_ext
        order.PriceOrder = 0
        order.Position = request.position
        order.Comment = f"Close position {request.position}"

        _log("info", "订单对象已构建, 准备发送: login=%s symbol=%s type=%s volume=%s",
             order.Login, order.Symbol, order.Type, order.Volume)

        # 发送订单
        sink = DealerSink()
        if not api.DealerSend(order, sink):
            error = mt5_error()
            _log("error", "DealerSend 失败: login=%s 错误=%s", request.login, error)
            return pb.ClosePositionResponse(
                ret_code=get_mt5_error_code(error) if error else ERROR_GENERIC,
                ret_msg=f"平仓失败: {get_mt5_error_message(error) if error else 'DealerSend failed'}",
                time_now=get_current_timestamp(),
                result=pb.ClosePositionResponse.Result()
            )

        _log("info", "DealerSend 成功, 等待回调结果 (超时20s)")

        if not sink.wait(timeout=20):
            _log("error", "等待 Dealer 回调超时: exception=%s", sink.exception)
            return pb.ClosePositionResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg=f"平仓超时: {sink.exception}",
                time_now=get_current_timestamp(),
                result=pb.ClosePositionResponse.Result()
            )

        _log("info", "收到 Dealer 回调: retcode=%s order_id=%s deal_id=%s",
             sink.retcode, sink.order, sink.deal_id)

        # 10036 = Position already closed (SL/TP triggered) — 用户意图已实现，视为成功
        # 10039 = Close order already exists — 已有平仓单在执行中，视为成功
        if sink.retcode in (10036, 10039):
            _log("info", "ClosePosition retcode=%s (position closing/closed), treating as success: position=%s",
                 sink.retcode, request.position)
            self._invalidate_user_cache(request.login)
            return pb.ClosePositionResponse(
                ret_code=SUCCESS,
                ret_msg="持仓正在平仓中" if sink.retcode == 10039 else "持仓已被止损/止盈平仓",
                time_now=get_current_timestamp(),
                result=pb.ClosePositionResponse.Result(
                    order_id=0,
                    close_price=0,
                    close_time=get_current_timestamp(),
                    profit=position_profit,
                )
            )

        if sink.retcode not in GOOD_RET_CODES:
            _log("error",
                 "平仓失败: retcode=%s login=%s position=%s symbol=%s "
                 "order_type=%s volume=%s order_id=%s deal_id=%s price=%s exception=%s",
                 sink.retcode, request.login, request.position,
                 target_position.Symbol, order.Type, order.Volume,
                 sink.order, sink.deal_id, sink.price, sink.exception)
            return pb.ClosePositionResponse(
                ret_code=sink.retcode,
                ret_msg=f"平仓失败: retcode={sink.retcode}",
                time_now=get_current_timestamp(),
                result=pb.ClosePositionResponse.Result()
            )

        # 获取平仓 profit: 优先从 deal 查询，查不到则用持仓浮动盈亏
        profit = 0.0
        deal_found = False

        # 方式1: DealID 非零时，直接按 ticket 查单条 deal (1-arg overload)
        if sink.deal_id:
            try:
                deal = api.DealRequest(sink.deal_id)
                if deal is not False and deal:
                    profit = float(getattr(deal, 'Profit', 0.0))
                    deal_found = True
                    _log("info", "DealRequest(ticket) 成功: deal_id=%s profit=%s",
                         sink.deal_id, profit)
            except Exception as e:
                _log("warning", "DealRequest(ticket) 异常: deal_id=%s err=%s", sink.deal_id, e)

        # 方式2: 按 login+时间范围查询，匹配 order_id (单次尝试，不重试)
        if not deal_found and sink.order:
            try:
                recent_from = int(time.time()) - 120
                recent_to = int(time.time()) + 60
                deals = api.DealRequest(request.login, recent_from, recent_to)
                if deals is not False and deals:
                    for d in deals:
                        d_order = int(getattr(d, 'Order', 0))
                        d_entry = int(getattr(d, 'Entry', -1))
                        if d_order == sink.order and d_entry == 1:
                            profit = float(getattr(d, 'Profit', 0.0))
                            deal_found = True
                            _log("info", "DealRequest(login,range) 匹配成功: order=%s deal=%s profit=%s",
                                 sink.order, getattr(d, 'Deal', '?'), profit)
                            break
            except Exception as e:
                _log("warning", "DealRequest(login,range) 异常: err=%s", e)

        # 方式3: deal 查不到时，用平仓前的持仓浮动盈亏作为 fallback
        if not deal_found:
            profit = position_profit
            _log("warning", "deal 未找到，使用持仓浮动盈亏: deal_id=%s position_profit=%s",
                 sink.deal_id, position_profit)

        _log("info", "平仓完成: login=%s position=%s order=%s profit=%s deal_found=%s",
             request.login, request.position, sink.order, profit, deal_found)
        self._invalidate_user_cache(request.login)
        return pb.ClosePositionResponse(
            ret_code=SUCCESS,
            ret_msg="平仓成功",
            time_now=get_current_timestamp(),
            result=pb.ClosePositionResponse.Result(
                order_id=sink.order,
                close_price=sink.price,
                close_time=get_current_timestamp(),
                profit=profit,
            )
        )
    
    @with_pool_connection
    def DeleteOrder(self, request, context):
        """删除挂单"""
        
        logger.info("DeleteOrder request order_id=%s login=%s", request.order_id, getattr(request, 'login', 0))
        
        if not request.order_id or request.order_id <= 0:
            return pb.DeleteOrderResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="Order ID 必须提供",
                time_now=get_current_timestamp()
            )
        
        api = self.api
        
        # 使用请求中的 login (用于缓存失效)
        login = getattr(request, 'login', 0) or 0
        
        if not api.OrderDelete(request.order_id):
            error = mt5_error()
            error_msg = error[2] if error and len(error) > 2 else "OrderDelete failed"
            # "Not found" 表示订单已不存在（已成交/已过期/已取消），视为撤单成功
            if error_msg == "Not found":
                logger.warning("DeleteOrder order_id=%s already gone (Not found), treating as success", request.order_id)
            else:
                logger.error("DeleteOrder failed order_id=%s err=%s", request.order_id, error)
                return pb.DeleteOrderResponse(
                    ret_code=get_mt5_error_code(error) if error else ERROR_GENERIC,
                    ret_msg=error_msg,
                    time_now=get_current_timestamp()
                )
        
        logger.info("DeleteOrder success order_id=%s login=%s", request.order_id, login)
        # 失效用户缓存，确保撤单后立即查询拿到最新数据
        if login:
            self._invalidate_user_cache(login)
        return pb.DeleteOrderResponse(
            ret_code=SUCCESS,
            ret_msg="删除成功",
            time_now=get_current_timestamp()
        )
    
    @with_pool_connection
    def RequestConfirm(self, request, context):
        """确认交易请求"""
        
        logger.info("RequestConfirm request id=%s", request.id)
        
        if not request.id or request.id <= 0:
            return pb.RequestConfirmResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="Request ID 必须提供",
                time_now=get_current_timestamp()
            )
        
        api = self.api
        confirm = mt5manager.MTConfirm(api)
        confirm.ID = request.id
        confirm.Retcode = request.retcode if request.retcode else 10009  # TRADE_RETCODE_DONE
        confirm.Volume = int(request.volume * 10000) if request.volume else 0
        confirm.Price = request.price if request.price else 0
        
        if not api.DealerAnswer(confirm):
            error = mt5_error()
            logger.error("RequestConfirm failed id=%s err=%s", request.id, error)
            return pb.RequestConfirmResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"确认失败: {error}",
                time_now=get_current_timestamp()
            )
        
        logger.info("RequestConfirm success id=%s", request.id)
        return pb.RequestConfirmResponse(
            ret_code=SUCCESS,
            ret_msg="确认成功",
            time_now=get_current_timestamp()
        )
    
    @with_pool_connection
    def RequestSend(self, request, context):
        """发送交易请求"""
        
        logger.info("RequestSend request")
        
        if not request.request:
            return pb.RequestSendResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="Request 必须提供",
                time_now=get_current_timestamp(),
                result=pb.DealerResponse()
            )
        
        # 验证必须字段
        if not request.request.login:
            return pb.RequestSendResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="Login 必须提供",
                time_now=get_current_timestamp(),
                result=pb.DealerResponse()
            )
        if not request.request.symbol:
            return pb.RequestSendResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="Symbol 必须提供",
                time_now=get_current_timestamp(),
                result=pb.DealerResponse()
            )
        if request.request.volume <= 0:
            return pb.RequestSendResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="Volume 必须大于 0",
                time_now=get_current_timestamp(),
                result=pb.DealerResponse()
            )
        
        api = self.api
        dealer_req = mt5manager.MTRequest(api)
        dealer_req.Login = request.request.login
        dealer_req.Symbol = request.request.symbol
        
        # 根据订单类型设置 Action 和 TypeFill
        order_type_lower = (request.request.type or "").strip().lower()
        if order_type_lower in ("buy", "sell"):
            dealer_req.Action = mt5manager.MTRequest.EnTradeActions.TA_DEALER_POS_EXECUTE
            dealer_req.TypeFill = mt5manager.MTOrder.EnOrderFilling.ORDER_FILL_FOK
        else:
            dealer_req.Action = mt5manager.MTRequest.EnTradeActions.TA_DEALER_ORD_PENDING
            dealer_req.TypeFill = mt5manager.MTOrder.EnOrderFilling.ORDER_FILL_RETURN
        
        dealer_req.TypeTime = mt5manager.MTOrder.EnOrderTime.ORDER_TIME_GTC
        
        try:
            dealer_req.Type = resolve_order_type(request.request.type)
        except ValueError as err:
            return pb.RequestSendResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg=str(err),
                time_now=get_current_timestamp(),
                result=pb.DealerResponse()
            )
        
        # Volume 需要乘以 10000 (0.01 lot = 100)
        dealer_req.Volume = int(request.request.volume * 10000)
        dealer_req.PriceOrder = float(request.request.price) if request.request.price else 0.0
        dealer_req.PriceSL = float(request.request.sl) if request.request.sl else 0.0
        dealer_req.PriceTP = float(request.request.tp) if request.request.tp else 0.0
        dealer_req.Comment = request.request.comment or ""
        dealer_req.TimeExpiration = request.request.time_expiration or 0

        sink = DealerSink()
        if not api.DealerSend(dealer_req, sink):
            error = mt5_error()
            logger.error("RequestSend DealerSend failed login=%s symbol=%s volume=%s type=%s err=%s",
                        request.request.login, request.request.symbol, request.request.volume, request.request.type, error)
            return pb.RequestSendResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"发送失败: {error}",
                time_now=get_current_timestamp(),
                result=pb.DealerResponse()
            )
        
        if not sink.wait(timeout=20):
            logger.error("RequestSend timeout login=%s symbol=%s volume=%s type=%s",
                        request.request.login, request.request.symbol, request.request.volume, request.request.type)
            return pb.RequestSendResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg="请求超时，请稍后重试",
                time_now=get_current_timestamp(),
                result=pb.DealerResponse()
            )
        
        if sink.exception:
            logger.error("RequestSend dealer sink exception login=%s symbol=%s volume=%s type=%s err=%s",
                        request.request.login, request.request.symbol, request.request.volume, request.request.type, sink.exception)
            return pb.RequestSendResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=str(sink.exception),
                time_now=get_current_timestamp(),
                result=pb.DealerResponse()
            )
        
        logger.info("RequestSend success order=%s", sink.orderId)
        self._invalidate_user_cache(request.request.login)
        return pb.RequestSendResponse(
            ret_code=SUCCESS,
            ret_msg="发送成功",
            time_now=get_current_timestamp(),
            result=pb.DealerResponse(order=sink.orderId)
        )

    # ========== 资金操作方法 (从 AdminService 移动) ==========
    
    @with_pool_connection
    def Deposit(self, request, context):
        """充值"""
        logger.info("Deposit request login=%s amount=%s", request.login, request.amount)
        
        if request.login <= 0 or request.amount <= 0:
            return pb.DepositResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="login/amount 参数无效",
                time_now=get_current_timestamp(),
                result=pb.AccountDetail(login=request.login),
            )
        
        api = self.api
        
        # 幂等性检查
        if request.comment:
            existing_deal_id = self._check_deal_exists_by_comment(
                api, request.login, request.comment, 
                mt5manager.MTDeal.EnDealAction.DEAL_BALANCE
            )
            if existing_deal_id == -1:
                return pb.DepositResponse(
                    ret_code=ERROR_TIMEOUT,
                    ret_msg="幂等检查超时，请查询交易记录确认状态后再决定是否重试",
                    time_now=get_current_timestamp(),
                    result=pb.AccountDetail(login=request.login),
                )
            if existing_deal_id:
                logger.info("[IDEMPOTENT] Deposit already executed: login=%s deal_id=%s", request.login, existing_deal_id)
                self._invalidate_user_cache(request.login)
                return pb.DepositResponse(
                    ret_code=SUCCESS,
                    ret_msg=f"充值已完成 (幂等响应, deal_id={existing_deal_id})",
                    time_now=get_current_timestamp(),
                    result=pb.AccountDetail(login=request.login),
                )
        
        try:
            deal_id = mt5_call_with_timeout(
                lambda: api.DealerBalance(request.login, request.amount,
                    mt5manager.MTDeal.EnDealAction.DEAL_BALANCE, request.comment),
                timeout=10,
                operation=f"DealerBalance(Deposit, login={request.login})"
            )
        except MT5TimeoutError as e:
            self._mark_conn_poisoned(e.operation)
            logger.error("Deposit timeout login=%s: %s", request.login, e)
            return pb.DepositResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg="充值超时: MT5 服务器响应慢",
                time_now=get_current_timestamp(),
                result=pb.AccountDetail(login=request.login),
            )
        
        if deal_id is False:
            raw_last_error = mt5manager.LastError()
            error = mt5_error()
            logger.error(
                "Deposit DealerBalance returned False: login=%s amount=%s comment='%s' "
                "raw_last_error=%s parsed_error=%s",
                request.login, request.amount, request.comment,
                raw_last_error, error,
            )
            return pb.DepositResponse(
                ret_code=get_mt5_error_code(error),
                ret_msg=f"充值失败: {get_mt5_error_message(error)}",
                time_now=get_current_timestamp(),
                result=pb.AccountDetail(login=request.login),
            )
        
        logger.info("Deposit success login=%s amount=%s deal_id=%s", request.login, request.amount, deal_id)
        
        # 入金成功后启用交易权限
        if request.enable_trading:
            try:
                user = mt5_call_with_timeout(lambda: api.UserRequest(request.login), timeout=10, operation="UserRequest")
                if user:
                    user.Rights = (
                        mt5manager.MTUser.EnUsersRights.USER_RIGHT_ENABLED |
                        mt5manager.MTUser.EnUsersRights.USER_RIGHT_PASSWORD |
                        mt5manager.MTUser.EnUsersRights.USER_RIGHT_EXPERT
                    )
                    mt5_call_with_timeout(lambda: api.UserUpdate(user), timeout=10, operation="UserUpdate")
                    logger.info("Deposit: enabled trading rights for login=%s", request.login)
            except Exception as e:
                logger.warning("Deposit: failed to enable trading rights: %s", e)
        
        self._invalidate_user_cache(request.login)
        return pb.DepositResponse(
            ret_code=SUCCESS,
            ret_msg="deposit success",
            time_now=get_current_timestamp(),
            result=pb.AccountDetail(login=request.login),
        )
    
    @with_pool_connection
    def Withdraw(self, request, context):
        """提现"""
        logger.info("Withdraw request login=%s amount=%s", request.login, request.amount)
        
        if request.login <= 0 or request.amount <= 0:
            return pb.WithdrawResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="login/amount 参数无效",
                time_now=get_current_timestamp(),
                result=pb.AccountDetail(login=request.login),
            )
        
        api = self.api
        
        # 幂等性检查
        if request.comment:
            existing_deal_id = self._check_deal_exists_by_comment(
                api, request.login, request.comment,
                mt5manager.MTDeal.EnDealAction.DEAL_BALANCE
            )
            if existing_deal_id == -1:
                return pb.WithdrawResponse(
                    ret_code=ERROR_TIMEOUT,
                    ret_msg="幂等检查超时，请查询交易记录确认状态后再决定是否重试",
                    time_now=get_current_timestamp(),
                    result=pb.AccountDetail(login=request.login),
                )
            if existing_deal_id:
                logger.info("[IDEMPOTENT] Withdraw already executed: login=%s deal_id=%s", request.login, existing_deal_id)
                self._invalidate_user_cache(request.login)
                return pb.WithdrawResponse(
                    ret_code=SUCCESS,
                    ret_msg=f"提现已完成 (幂等响应, deal_id={existing_deal_id})",
                    time_now=get_current_timestamp(),
                    result=pb.AccountDetail(login=request.login),
                )
        
        try:
            deal_id = mt5_call_with_timeout(
                lambda: api.DealerBalance(request.login, -request.amount,
                    mt5manager.MTDeal.EnDealAction.DEAL_BALANCE, request.comment),
                timeout=10,
                operation=f"DealerBalance(Withdraw, login={request.login})"
            )
        except MT5TimeoutError as e:
            self._mark_conn_poisoned(e.operation)
            logger.error("Withdraw timeout login=%s: %s", request.login, e)
            return pb.WithdrawResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg="提现超时: MT5 服务器响应慢",
                time_now=get_current_timestamp(),
                result=pb.AccountDetail(login=request.login),
            )
        
        if deal_id is False:
            # LastError() 是全局状态，可能是上次操作残留的，不一定反映本次失败原因
            raw_last_error = mt5manager.LastError()
            error = mt5_error()
            logger.error(
                "Withdraw DealerBalance returned False: login=%s amount=%s comment='%s' "
                "raw_last_error=%s parsed_error=%s",
                request.login, request.amount, request.comment,
                raw_last_error, error,
            )
            return pb.WithdrawResponse(
                ret_code=get_mt5_error_code(error),
                ret_msg=f"提现失败: {get_mt5_error_message(error)}",
                time_now=get_current_timestamp(),
                result=pb.AccountDetail(login=request.login),
            )
        
        logger.info("Withdraw success login=%s amount=%s deal_id=%s", request.login, request.amount, deal_id)
        self._invalidate_user_cache(request.login)
        return pb.WithdrawResponse(
            ret_code=SUCCESS,
            ret_msg="withdraw success",
            time_now=get_current_timestamp(),
            result=pb.AccountDetail(login=request.login),
        )
    
    @with_pool_connection
    def CreditDeposit(self, request, context):
        """信用充值"""
        logger.info("CreditDeposit request login=%s amount=%s", request.login, request.amount)
        
        if request.login <= 0 or request.amount <= 0:
            return pb.CreditDepositResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="login/amount 参数无效",
                time_now=get_current_timestamp(),
                result=pb.AccountDetail(login=request.login),
            )
        
        api = self.api
        
        # 幂等性检查
        if request.comment:
            existing_deal_id = self._check_deal_exists_by_comment(
                api, request.login, request.comment,
                mt5manager.MTDeal.EnDealAction.DEAL_CREDIT
            )
            if existing_deal_id == -1:
                return pb.CreditDepositResponse(
                    ret_code=ERROR_TIMEOUT,
                    ret_msg="幂等检查超时，请查询交易记录确认状态后再决定是否重试",
                    time_now=get_current_timestamp(),
                    result=pb.AccountDetail(login=request.login),
                )
            if existing_deal_id:
                logger.info("[IDEMPOTENT] CreditDeposit already executed: login=%s deal_id=%s", request.login, existing_deal_id)
                self._invalidate_user_cache(request.login)
                return pb.CreditDepositResponse(
                    ret_code=SUCCESS,
                    ret_msg=f"信用充值已完成 (幂等响应, deal_id={existing_deal_id})",
                    time_now=get_current_timestamp(),
                    result=pb.AccountDetail(login=request.login),
                )
        
        try:
            deal_id = mt5_call_with_timeout(
                lambda: api.DealerBalance(request.login, request.amount,
                    mt5manager.MTDeal.EnDealAction.DEAL_CREDIT, request.comment),
                timeout=10,
                operation=f"DealerBalance(CreditDeposit, login={request.login})"
            )
        except MT5TimeoutError as e:
            self._mark_conn_poisoned(e.operation)
            logger.error("CreditDeposit timeout login=%s: %s", request.login, e)
            return pb.CreditDepositResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg="信用充值超时: MT5 服务器响应慢",
                time_now=get_current_timestamp(),
                result=pb.AccountDetail(login=request.login),
            )
        
        if deal_id is False:
            raw_last_error = mt5manager.LastError()
            error = mt5_error()
            logger.error(
                "CreditDeposit DealerBalance returned False: login=%s amount=%s comment='%s' "
                "raw_last_error=%s parsed_error=%s",
                request.login, request.amount, request.comment,
                raw_last_error, error,
            )
            return pb.CreditDepositResponse(
                ret_code=get_mt5_error_code(error),
                ret_msg=f"信用充值失败: {get_mt5_error_message(error)}",
                time_now=get_current_timestamp(),
                result=pb.AccountDetail(login=request.login),
            )
        
        logger.info("CreditDeposit success login=%s amount=%s deal_id=%s", request.login, request.amount, deal_id)
        self._invalidate_user_cache(request.login)
        return pb.CreditDepositResponse(
            ret_code=SUCCESS,
            ret_msg="credit deposit success",
            time_now=get_current_timestamp(),
            result=pb.AccountDetail(login=request.login),
        )
    
    @with_pool_connection
    def CreditWithdraw(self, request, context):
        """信用提现"""
        logger.info("CreditWithdraw request login=%s amount=%s", request.login, request.amount)
        
        if request.login <= 0 or request.amount <= 0:
            return pb.CreditWithdrawResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="login/amount 参数无效",
                time_now=get_current_timestamp(),
                result=pb.AccountDetail(login=request.login),
            )
        
        api = self.api
        
        # 幂等性检查
        if request.comment:
            existing_deal_id = self._check_deal_exists_by_comment(
                api, request.login, request.comment,
                mt5manager.MTDeal.EnDealAction.DEAL_CREDIT
            )
            if existing_deal_id == -1:
                return pb.CreditWithdrawResponse(
                    ret_code=ERROR_TIMEOUT,
                    ret_msg="幂等检查超时，请查询交易记录确认状态后再决定是否重试",
                    time_now=get_current_timestamp(),
                    result=pb.AccountDetail(login=request.login),
                )
            if existing_deal_id:
                logger.info("[IDEMPOTENT] CreditWithdraw already executed: login=%s deal_id=%s", request.login, existing_deal_id)
                self._invalidate_user_cache(request.login)
                return pb.CreditWithdrawResponse(
                    ret_code=SUCCESS,
                    ret_msg=f"信用提现已完成 (幂等响应, deal_id={existing_deal_id})",
                    time_now=get_current_timestamp(),
                    result=pb.AccountDetail(login=request.login),
                )
        
        try:
            deal_id = mt5_call_with_timeout(
                lambda: api.DealerBalance(request.login, -request.amount,
                    mt5manager.MTDeal.EnDealAction.DEAL_CREDIT, request.comment),
                timeout=10,
                operation=f"DealerBalance(CreditWithdraw, login={request.login})"
            )
        except MT5TimeoutError as e:
            self._mark_conn_poisoned(e.operation)
            logger.error("CreditWithdraw timeout login=%s: %s", request.login, e)
            return pb.CreditWithdrawResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg="信用提现超时: MT5 服务器响应慢",
                time_now=get_current_timestamp(),
                result=pb.AccountDetail(login=request.login),
            )
        
        if deal_id is False:
            raw_last_error = mt5manager.LastError()
            error = mt5_error()
            logger.error(
                "CreditWithdraw DealerBalance returned False: login=%s amount=%s comment='%s' "
                "raw_last_error=%s parsed_error=%s",
                request.login, request.amount, request.comment,
                raw_last_error, error,
            )
            return pb.CreditWithdrawResponse(
                ret_code=get_mt5_error_code(error),
                ret_msg=f"信用提现失败: {get_mt5_error_message(error)}",
                time_now=get_current_timestamp(),
                result=pb.AccountDetail(login=request.login),
            )
        
        logger.info("CreditWithdraw success login=%s amount=%s deal_id=%s", request.login, request.amount, deal_id)
        self._invalidate_user_cache(request.login)
        return pb.CreditWithdrawResponse(
            ret_code=SUCCESS,
            ret_msg="credit withdraw success",
            time_now=get_current_timestamp(),
            result=pb.AccountDetail(login=request.login),
        )

    # ========== 订单管理方法 (从 AdminService 移动) ==========
    
    @with_pool_connection
    def UpdateOrder(self, request, context):
        """更新订单（限价单修改价格/止损/止盈）"""
        logger.info("UpdateOrder request order_id=%s", request.order_id)
        
        if not request.order_id or request.order_id <= 0:
            return pb.UpdateOrderResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="Order ID 必须提供",
                time_now=get_current_timestamp()
            )
        
        api = self.api
        
        try:
            order = mt5_call_with_timeout(
                lambda: api.OrderRequest(request.order_id),
                timeout=10,
                operation="OrderRequest"
            )
        except MT5TimeoutError as e:
            self._mark_conn_poisoned(e.operation)
            logger.error("UpdateOrder OrderRequest timeout: %s", e)
            return pb.UpdateOrderResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg=f"MT5 API 超时: {e}",
                time_now=get_current_timestamp()
            )
        
        if not order:
            login = request.order.login if request.order else 0
            if login > 0:
                logger.info("UpdateOrder order not found, trying as position. order_id=%s login=%s",
                           request.order_id, login)
                return self._modify_position_sltp(api, request)
            return pb.UpdateOrderResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="订单不存在",
                time_now=get_current_timestamp()
            )
        
        order_state = order.State if hasattr(order, 'State') else 0
        if order_state == 4:  # ORDER_STATE_FILLED
            login = request.order.login if request.order else 0
            if login > 0:
                logger.info("UpdateOrder order is FILLED, modifying position instead. order_id=%s", request.order_id)
                return self._modify_position_sltp(api, request)
            return pb.UpdateOrderResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="订单已成交，修改止损止盈需要提供 login",
                time_now=get_current_timestamp()
            )
        
        if request.order:
            if request.order.price_order > 0:
                order.PriceOrder = request.order.price_order
            if request.order.price_sl >= 0:
                order.PriceSL = request.order.price_sl
            if request.order.price_tp >= 0:
                order.PriceTP = request.order.price_tp
            if request.order.time_expiration > 0:
                order.TimeExpiration = request.order.time_expiration
                order.TypeTime = mt5manager.MTOrder.EnOrderTime.ORDER_TIME_SPECIFIED
                logger.info("UpdateOrder set TypeTime=SPECIFIED, TimeExpiration=%d", request.order.time_expiration)
            if request.order.comment:
                order.Comment = request.order.comment
        
        try:
            update_result = mt5_call_with_timeout(
                lambda: api.OrderUpdate(order),
                timeout=10,
                operation="OrderUpdate"
            )
        except MT5TimeoutError as e:
            self._mark_conn_poisoned(e.operation)
            logger.error("UpdateOrder timeout order_id=%s: %s", request.order_id, e)
            return pb.UpdateOrderResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg=f"MT5 API 超时: {e}",
                time_now=get_current_timestamp()
            )
        
        if not update_result:
            error = mt5_error()
            logger.error("UpdateOrder failed order_id=%s err=%s", request.order_id, error)
            return pb.UpdateOrderResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"更新失败: {error}",
                time_now=get_current_timestamp()
            )
        
        logger.info("UpdateOrder success order_id=%s", request.order_id)
        # 更新挂单后失效缓存
        if request.order and request.order.login > 0:
            self._invalidate_user_cache(request.order.login)
        return pb.UpdateOrderResponse(
            ret_code=SUCCESS,
            ret_msg="更新成功",
            time_now=get_current_timestamp()
        )
    
    def _modify_position_sltp(self, api, request):
        """修改持仓的止损止盈"""
        login = request.order.login
        position_id = request.order_id
        
        try:
            positions = mt5_call_with_timeout(
                lambda: api.PositionRequestByTickets([position_id]),
                timeout=30,
                operation="PositionRequestByTickets",
            )
        except MT5TimeoutError as e:
            self._mark_conn_poisoned(e.operation)
            logger.error("ModifyPosition PositionRequestByTickets timeout login=%s position=%s: %s", login, position_id, e)
            return pb.UpdateOrderResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg=f"MT5 API 超时: {e}",
                time_now=get_current_timestamp()
            )
        
        target_pos = None
        for pos in (positions or []):
            if pos.Position == position_id:
                target_pos = pos
                break
        
        if not target_pos:
            logger.error("ModifyPosition position not found login=%s position_id=%s", login, position_id)
            return pb.UpdateOrderResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg=f"持仓 {position_id} 不存在",
                time_now=get_current_timestamp()
            )
        
        dealer_req = mt5manager.MTRequest(api)
        dealer_req.Action = mt5manager.MTRequest.EnTradeActions.TA_DEALER_POS_MODIFY
        dealer_req.Login = login
        dealer_req.Symbol = target_pos.Symbol
        dealer_req.Position = position_id
        dealer_req.Type = target_pos.Action
        dealer_req.Volume = int(target_pos.VolumeExt / 10000) if target_pos.VolumeExt > 0 else target_pos.Volume
        dealer_req.PriceOrder = target_pos.PriceOpen
        dealer_req.PriceSL = request.order.price_sl if request.order.price_sl >= 0 else target_pos.PriceSL
        dealer_req.PriceTP = request.order.price_tp if request.order.price_tp >= 0 else target_pos.PriceTP
        
        logger.info("ModifyPosition sending TA_DEALER_POS_MODIFY login=%s position=%s SL=%s TP=%s",
                   login, position_id, dealer_req.PriceSL, dealer_req.PriceTP)
        
        sink = DealerSink()
        if not api.DealerSend(dealer_req, sink):
            error = mt5_error()
            logger.error("ModifyPosition DealerSend failed login=%s position=%s err=%s", login, position_id, error)
            return pb.UpdateOrderResponse(
                ret_code=ERROR_GENERIC,
                ret_msg=f"修改持仓失败: {error}",
                time_now=get_current_timestamp()
            )
        
        if not sink.wait(timeout=20):
            logger.error("ModifyPosition DealerSend timeout login=%s position=%s", login, position_id)
            return pb.UpdateOrderResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg="修改持仓超时",
                time_now=get_current_timestamp()
            )
        
        if sink.retcode not in GOOD_RET_CODES:
            desc = get_mt5_retcode_desc(sink.retcode)
            logger.error("ModifyPosition failed login=%s position=%s retcode=%s", login, position_id, sink.retcode)
            return pb.UpdateOrderResponse(
                ret_code=sink.retcode,
                ret_msg=f"修改持仓失败: {desc}",
                time_now=get_current_timestamp()
            )
        
        logger.info("ModifyPosition success login=%s position=%s", login, position_id)
        self._invalidate_user_cache(login)
        return pb.UpdateOrderResponse(
            ret_code=SUCCESS,
            ret_msg="持仓止损止盈修改成功",
            time_now=get_current_timestamp()
        )

    # ========== Dealer 请求方法 (从 QueryService 移动) ==========
    
    @with_pool_connection
    def RequestFirst(self, request, context):
        """获取第一个 Dealer 请求"""
        logger.info("RequestFirst request")
        api = self.api
        
        try:
            req = mt5_call_with_timeout(
                lambda: api.DealerGet(),
                timeout=10,
                operation="DealerGet"
            )
        except MT5TimeoutError as e:
            self._mark_conn_poisoned(e.operation)
            logger.error("RequestFirst timeout: %s", e)
            return pb.RequestFirstResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg=f"MT5 API 超时: {e}",
                time_now=get_current_timestamp(),
                result=pb.MTRequest()
            )
        
        if not req:
            return pb.RequestFirstResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="没有可用的请求",
                time_now=get_current_timestamp(),
                result=pb.MTRequest()
            )
        
        request_detail = build_mt_request(req)
        logger.info("RequestFirst success id=%s", request_detail.id)
        return pb.RequestFirstResponse(
            ret_code=SUCCESS,
            ret_msg="获取成功",
            time_now=get_current_timestamp(),
            result=request_detail
        )
    
    @with_pool_connection
    def RequestLock(self, request, context):
        """锁定 Dealer 请求"""
        logger.info("RequestLock request id=%s", request.id)
        
        if not request.id or request.id <= 0:
            return pb.RequestLockResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="Request ID 必须提供",
                time_now=get_current_timestamp(),
                result=pb.MTRequest()
            )
        
        api = self.api
        
        try:
            req = mt5_call_with_timeout(
                lambda: api.DealerLock(request.id),
                timeout=10,
                operation="DealerLock"
            )
        except MT5TimeoutError as e:
            self._mark_conn_poisoned(e.operation)
            logger.error("RequestLock timeout: %s", e)
            return pb.RequestLockResponse(
                ret_code=ERROR_TIMEOUT,
                ret_msg=f"MT5 API 超时: {e}",
                time_now=get_current_timestamp(),
                result=pb.MTRequest()
            )
        
        if not req:
            return pb.RequestLockResponse(
                ret_code=ERROR_INVALID_PARAM,
                ret_msg="请求不存在或已被锁定",
                time_now=get_current_timestamp(),
                result=pb.MTRequest()
            )
        
        request_detail = build_mt_request(req)
        logger.info("RequestLock success id=%s", request.id)
        return pb.RequestLockResponse(
            ret_code=SUCCESS,
            ret_msg="锁定成功",
            time_now=get_current_timestamp(),
            result=request_detail
        )