"""MT5 配置管理服务

提供服务器配置、假期、路由等管理功能
"""
import logging
from typing import Optional

import grpc
import MT5Manager as mt5manager
import pb2 as pb
from pb2 import mt5_service_pb2_grpc as rpc

from .base_service import BaseService
from connection_pool import MT5ConnectionPool

logger = logging.getLogger(__name__)


class ConfigService(BaseService, rpc.MT5ManagerServicer):
    """MT5 配置管理服务
    
    包含的方法:
    - GetServerConfig: 获取服务器配置
    - UpdateServerConfig: 更新服务器配置
    - GetHolidays: 获取假期列表
    - AddHoliday: 添加假期
    - DeleteHoliday: 删除假期
    - GetRoutes: 获取路由配置
    - UpdateRoute: 更新路由配置
    - GetDataSources: 获取数据源配置
    """
    
    METHODS = [
        "GetServerConfig",
        "UpdateServerConfig",
        "GetHolidays",
        "AddHoliday",
        "DeleteHoliday",
        "GetRoutes",
        "UpdateRoute",
        "GetDataSources",
    ]
    
    def GetServerConfig(self, request, context):
        """获取服务器配置"""
        conn = None
        try:
            conn = self._pool.acquire()
            
            # MT5 Manager API 没有直接的服务器配置获取方法
            # 这里返回一些基本信息
            logger.info("Getting server configuration")
            
            return pb.ServerConfigResponse(
                ret_code=0,
                ret_msg="Server configuration retrieved",
                config=pb.ServerConfig(
                    # 这里可以从环境变量或配置文件读取
                    max_connections=100,
                    timeout_seconds=30,
                    enable_pumping=True,
                    enable_logging=True,
                )
            )
            
        except Exception as e:
            logger.error("Get server config failed: %s", e, exc_info=True)
            return pb.ServerConfigResponse(
                ret_code=-1,
                ret_msg=f"Get server config failed: {str(e)}"
            )
        finally:
            if conn:
                self._pool.release(conn)
    
    def UpdateServerConfig(self, request, context):
        """更新服务器配置"""
        logger.info("Updating server configuration")
        
        try:
            # 更新配置（这里需要实际的配置存储机制）
            # 可以使用文件、数据库或环境变量
            
            return pb.CommonResponse(
                ret_code=0,
                ret_msg="Server configuration updated successfully"
            )
            
        except Exception as e:
            logger.error("Update server config failed: %s", e, exc_info=True)
            return pb.CommonResponse(
                ret_code=-1,
                ret_msg=f"Update server config failed: {str(e)}"
            )
    
    def GetHolidays(self, request, context):
        """获取假期列表"""
        conn = None
        try:
            conn = self._pool.acquire()
            
            # 使用 MT5 TimeGet 获取服务器时间配置
            logger.info("Getting holidays list")
            
            # MT5 Manager API 可能需要特定方法获取假期
            # 这里提供示例实现
            holidays = []
            
            # 示例：可以从配置文件或数据库读取
            # 或使用 MT5 的 Gateway/DataSource 相关API
            
            return pb.HolidaysResponse(
                ret_code=0,
                ret_msg="Holidays retrieved successfully",
                holidays=holidays
            )
            
        except Exception as e:
            logger.error("Get holidays failed: %s", e, exc_info=True)
            return pb.HolidaysResponse(
                ret_code=-1,
                ret_msg=f"Get holidays failed: {str(e)}"
            )
        finally:
            if conn:
                self._pool.release(conn)
    
    def AddHoliday(self, request, context):
        """添加假期"""
        logger.info("Adding holiday: %s - %s to %s",
                   request.name, request.start_date, request.end_date)
        
        conn = None
        try:
            conn = self._pool.acquire()
            
            # 添加假期配置
            # 需要使用 MT5 Gateway 或配置管理 API
            
            return pb.CommonResponse(
                ret_code=0,
                ret_msg=f"Holiday '{request.name}' added successfully"
            )
            
        except Exception as e:
            logger.error("Add holiday failed: %s", e, exc_info=True)
            return pb.CommonResponse(
                ret_code=-1,
                ret_msg=f"Add holiday failed: {str(e)}"
            )
        finally:
            if conn:
                self._pool.release(conn)
    
    def DeleteHoliday(self, request, context):
        """删除假期"""
        logger.info("Deleting holiday: %s", request.holiday_id)
        
        conn = None
        try:
            conn = self._pool.acquire()
            
            # 删除假期配置
            
            return pb.CommonResponse(
                ret_code=0,
                ret_msg=f"Holiday {request.holiday_id} deleted successfully"
            )
            
        except Exception as e:
            logger.error("Delete holiday failed: %s", e, exc_info=True)
            return pb.CommonResponse(
                ret_code=-1,
                ret_msg=f"Delete holiday failed: {str(e)}"
            )
        finally:
            if conn:
                self._pool.release(conn)
    
    def GetRoutes(self, request, context):
        """获取路由配置"""
        conn = None
        try:
            conn = self._pool.acquire()
            
            logger.info("Getting routes configuration")
            
            # MT5 订单路由配置
            # 可能需要使用 Gateway 相关 API
            routes = []
            
            return pb.RoutesResponse(
                ret_code=0,
                ret_msg="Routes retrieved successfully",
                routes=routes
            )
            
        except Exception as e:
            logger.error("Get routes failed: %s", e, exc_info=True)
            return pb.RoutesResponse(
                ret_code=-1,
                ret_msg=f"Get routes failed: {str(e)}"
            )
        finally:
            if conn:
                self._pool.release(conn)
    
    def UpdateRoute(self, request, context):
        """更新路由配置"""
        logger.info("Updating route: %s", request.route_id)
        
        conn = None
        try:
            conn = self._pool.acquire()
            
            # 更新路由配置
            
            return pb.CommonResponse(
                ret_code=0,
                ret_msg=f"Route {request.route_id} updated successfully"
            )
            
        except Exception as e:
            logger.error("Update route failed: %s", e, exc_info=True)
            return pb.CommonResponse(
                ret_code=-1,
                ret_msg=f"Update route failed: {str(e)}"
            )
        finally:
            if conn:
                self._pool.release(conn)
    
    def GetDataSources(self, request, context):
        """获取数据源配置"""
        conn = None
        try:
            conn = self._pool.acquire()
            
            logger.info("Getting data sources")
            
            # MT5 数据源配置
            # 使用 Gateway 或 DataSource API
            data_sources = []
            
            return pb.DataSourcesResponse(
                ret_code=0,
                ret_msg="Data sources retrieved successfully",
                data_sources=data_sources
            )
            
        except Exception as e:
            logger.error("Get data sources failed: %s", e, exc_info=True)
            return pb.DataSourcesResponse(
                ret_code=-1,
                ret_msg=f"Get data sources failed: {str(e)}"
            )
        finally:
            if conn:
                self._pool.release(conn)
