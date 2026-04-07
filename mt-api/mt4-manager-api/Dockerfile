# MT4 Manager API Dockerfile
#
# 基于 tobix/pywine 镜像，通过 Wine 运行 Windows-only mtmanapi.dll。
# mtmanapi.dll 通过 volume mount 挂载至 /app/api/mtmanapi.dll。

FROM tobix/pywine:3.11

WORKDIR /app

ADD requirements.txt .

# https://github.com/webcomics/pywine/issues/65
RUN wine python -m pip install -r requirements.txt

# 复制proto文件并生成gRPC代码
ADD proto/ ./proto/

# 生成 pb2 文件到 server/pb2 目录
RUN mkdir -p server/pb2 && \
    wine python -m grpc_tools.protoc \
        -I=proto \
        --python_out=server/pb2 \
        --grpc_python_out=server/pb2 \
        --pyi_out=server/pb2 \
        proto/common.proto \
        proto/admin.proto \
        proto/trade.proto \
        proto/dealer.proto \
        proto/query.proto && \
    # 修复导入路径 (Linux sed语法)
    cd server/pb2 && for f in *.py; do \
        sed -i 's/^import \([a-z_]*\)_pb2 as/from pb2 import \1_pb2 as/' "$f"; \
    done && \
    # 生成 __init__.py
    echo "# pb2 模块统一导出" > __init__.py && \
    echo "from .common_pb2 import *" >> __init__.py && \
    echo "from .admin_pb2 import *" >> __init__.py && \
    echo "from .trade_pb2 import *" >> __init__.py && \
    echo "from .dealer_pb2 import *" >> __init__.py && \
    echo "from .query_pb2 import *" >> __init__.py

# 复制剩余代码
ADD . .

EXPOSE 9001

ENV MT4_ACCESS_SERVER="localhost" \
    MT4_PORT="443" \
    MANAGER_LOGIN="1000" \
    MANAGER_PASSWORD="" \
    MT4_POOL_MIN="1" \
    MT4_POOL_MAX="5" \
    GRPC_PORT="9001" \
    MT4_SERVICE_MODE="all" \
    MT4_PUMPING_ENABLED="false" \
    AUTH_ENABLED="false" \
    REDIS_CACHE_ENABLED="false" \
    XDG_RUNTIME_DIR="/tmp/runtime-dir" \
    PYTHONIOENCODING="utf-8"

CMD ["wine", "python", "server/server.py"]
