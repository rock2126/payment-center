"""服务层基类"""
import logging
import time
from functools import wraps
from connection_pool import MT4ConnectionPool

logger = logging.getLogger(__name__)


def with_pool_connection(method):
    """装饰器: 自动从连接池获取连接, 完成后自动释放"""
    @wraps(method)
    def wrapper(self, request, context):
        start = time.time()
        method_name = method.__name__
        try:
            with self._pool.get_connection() as conn_wrapper:
                result = method(self, request, context, conn_wrapper)
                elapsed = time.time() - start
                if elapsed > 3.0:
                    logger.warning("[%s] Slow call: %.2fs", method_name, elapsed)
                return result
        except Exception as e:
            elapsed = time.time() - start
            logger.error("[%s] Error (%.2fs): %s", method_name, elapsed, e, exc_info=True)
            raise
    return wrapper


class BaseService:
    """所有服务的基类"""

    def __init__(self, pool: MT4ConnectionPool):
        self._pool = pool
        logger.info("%s initialized", self.__class__.__name__)
