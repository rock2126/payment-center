.PHONY: proto install run test docker-build clean help

PYTHON    ?= python3
OUT_DIR   ?= server/pb2
IMAGE     ?= mt4-manager-api:latest

## 生成 protobuf / gRPC 桩代码
proto:
	bash gen.sh

## 安装 Python 依赖
install:
	$(PYTHON) -m pip install -r requirements.txt

## 本地运行服务（需要 Windows 环境或 Wine + MT4 DLL）
run:
	cd server && $(PYTHON) server.py

## 运行测试
test:
	$(PYTHON) -m pytest test/ -v

## 构建 Docker 镜像
docker-build:
	docker build -t $(IMAGE) .

## Docker 运行
docker-run:
	docker run --rm \
		-e MT4_ACCESS_SERVER=$(MT4_ACCESS_SERVER) \
		-e MT4_PORT=$(MT4_PORT) \
		-e MANAGER_LOGIN=$(MANAGER_LOGIN) \
		-e MANAGER_PASSWORD=$(MANAGER_PASSWORD) \
		-e MT4_POOL_MIN=1 \
		-e MT4_POOL_MAX=3 \
		-e MT4_SERVICE_MODE=all \
		-p 9001:9001 \
		$(IMAGE)

## 清理生成文件
clean:
	find $(OUT_DIR) -name '*_pb2*.py' -o -name '*_pb2*.pyi' | xargs rm -f 2>/dev/null || true
	find . -name '__pycache__' -type d | xargs rm -rf 2>/dev/null || true
	find . -name '*.pyc' | xargs rm -f 2>/dev/null || true

## 帮助
help:
	@echo "Available targets:"
	@echo "  proto         - Generate gRPC Python stubs from .proto files"
	@echo "  install       - Install Python dependencies"
	@echo "  run           - Start gRPC server locally (requires MT4 DLL)"
	@echo "  test          - Run test suite"
	@echo "  docker-build  - Build Docker image"
	@echo "  docker-run    - Run in Docker (set MT4_* env vars)"
	@echo "  clean         - Remove generated and compiled files"
