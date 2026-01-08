#!/bin/bash

# ==========================================
# Local Development Quick Start
# ==========================================

set -e

echo "=========================================="
echo "Mars Backend - Local Development Setup"
echo "=========================================="
echo ""

# 检查 .env 文件
if [ ! -f .env ]; then
  echo "Creating .env file from template..."
  cp .env.example .env
  echo "⚠️  Please edit .env and fill in your secrets"
  echo ""
  read -p "Press Enter after updating .env file..."
fi

# 加载环境变量
export $(grep -v '^#' .env | xargs)

echo "Checking prerequisites..."
echo "-------------------------"

# 检查 Bun
if ! command -v bun &> /dev/null; then
  echo "❌ Bun not installed"
  echo "Installing Bun..."
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
fi
echo "✓ Bun: $(bun --version)"

# 检查 PostgreSQL
if command -v psql &> /dev/null; then
  echo "✓ PostgreSQL client installed"
else
  echo "⚠️  PostgreSQL client not found (optional for local dev)"
fi

# 检查 Redis
if command -v redis-cli &> /dev/null; then
  echo "✓ Redis client installed"
else
  echo "⚠️  Redis client not found (optional for local dev)"
fi

echo ""

# 安装依赖
if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  bun install
fi

echo ""
echo "=========================================="
echo "Choose deployment mode:"
echo "=========================================="
echo ""
echo "1) Docker (Recommended - All services included)"
echo "2) Local (Requires PostgreSQL + Redis installed)"
echo "3) Exit"
echo ""
read -p "Enter choice [1-3]: " choice

case $choice in
  1)
    echo ""
    echo "Starting Docker services..."
    echo "----------------------------"
    
    # 检查 Docker
    if ! command -v docker &> /dev/null; then
      echo "❌ Docker not installed. Please install Docker first."
      exit 1
    fi
    
    # 启动 Docker Compose
    docker-compose -f docker-compose.standalone.yml up -d
    
    echo ""
    echo "✓ Docker services started"
    echo ""
    echo "Services running:"
    docker-compose -f docker-compose.standalone.yml ps
    echo ""
    echo "View logs: docker-compose -f docker-compose.standalone.yml logs -f backend"
    echo "Stop services: docker-compose -f docker-compose.standalone.yml down"
    ;;
    
  2)
    echo ""
    echo "Starting local development server..."
    echo "------------------------------------"
    
    # 检查 PostgreSQL 连接
    if [ -n "$DATABASE_URL" ]; then
      echo "Testing PostgreSQL connection..."
      psql "$DATABASE_URL" -c "SELECT 1;" &> /dev/null && echo "✓ PostgreSQL connected" || echo "⚠️  PostgreSQL connection failed"
    fi
    
    # 检查 Redis 连接
    if [ -n "$REDIS_URL" ]; then
      echo "Testing Redis connection..."
      redis-cli -u "$REDIS_URL" ping &> /dev/null && echo "✓ Redis connected" || echo "⚠️  Redis connection failed"
    fi
    
    echo ""
    echo "Starting Bun server with auto-reload..."
    bun run bun:dev
    ;;
    
  3)
    echo "Exiting..."
    exit 0
    ;;
    
  *)
    echo "Invalid choice"
    exit 1
    ;;
esac
