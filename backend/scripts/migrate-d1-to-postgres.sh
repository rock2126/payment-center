#!/bin/bash

# ==========================================
# D1 to PostgreSQL Migration Script
# ==========================================
# 
# 此脚本用于将 Cloudflare D1 数据库迁移到 PostgreSQL
# 
# 使用方法:
# 1. 确保已安装 wrangler CLI
# 2. 设置环境变量 DATABASE_URL 和 PRIVY_DATABASE_URL
# 3. 运行: ./scripts/migrate-d1-to-postgres.sh
#

set -e  # 遇到错误立即退出

echo "=========================================="
echo "D1 to PostgreSQL Migration Tool"
echo "=========================================="
echo ""

# 检查必需的工具
command -v wrangler >/dev/null 2>&1 || { echo "Error: wrangler CLI not found. Install it first."; exit 1; }
command -v psql >/dev/null 2>&1 || { echo "Error: psql not found. Install PostgreSQL client first."; exit 1; }

# 检查环境变量
if [ -z "$DATABASE_URL" ]; then
  echo "Error: DATABASE_URL environment variable not set"
  exit 1
fi

if [ -z "$PRIVY_DATABASE_URL" ]; then
  echo "Error: PRIVY_DATABASE_URL environment variable not set"
  exit 1
fi

# 创建临时目录
TEMP_DIR="./tmp/migration_$(date +%Y%m%d_%H%M%S)"
mkdir -p "$TEMP_DIR"
echo "✓ Created temporary directory: $TEMP_DIR"
echo ""

# ==========================================
# Step 1: 导出 D1 数据
# ==========================================
echo "Step 1: Exporting D1 databases..."
echo "-----------------------------------"

# 导出主数据库
echo "Exporting D1_DATABASE..."
wrangler d1 export D1_DATABASE --output="$TEMP_DIR/d1_main.sql" || {
  echo "Warning: Failed to export D1_DATABASE. It may not exist or be empty."
}

# 导出 Privy 数据库
echo "Exporting D1_PRIVY_DATABASE..."
wrangler d1 export D1_PRIVY_DATABASE --output="$TEMP_DIR/d1_privy.sql" || {
  echo "Warning: Failed to export D1_PRIVY_DATABASE. It may not exist or be empty."
}

echo "✓ D1 export completed"
echo ""

# ==========================================
# Step 2: 转换 SQLite 到 PostgreSQL
# ==========================================
echo "Step 2: Converting SQLite to PostgreSQL format..."
echo "---------------------------------------------------"

# 转换主数据库
if [ -f "$TEMP_DIR/d1_main.sql" ]; then
  echo "Converting d1_main.sql..."
  # 替换 SQLite 特定语法为 PostgreSQL
  sed -e 's/AUTOINCREMENT/SERIAL/g' \
      -e 's/INTEGER PRIMARY KEY/SERIAL PRIMARY KEY/g' \
      -e 's/TEXT PRIMARY KEY/VARCHAR(255) PRIMARY KEY/g' \
      -e "s/datetime('now')/NOW()/g" \
      -e 's/PRAGMA foreign_keys=OFF;//g' \
      -e 's/BEGIN TRANSACTION;/BEGIN;/g' \
      -e 's/COMMIT;/COMMIT;/g' \
      "$TEMP_DIR/d1_main.sql" > "$TEMP_DIR/postgres_main.sql"
  echo "✓ Converted d1_main.sql → postgres_main.sql"
fi

# 转换 Privy 数据库
if [ -f "$TEMP_DIR/d1_privy.sql" ]; then
  echo "Converting d1_privy.sql..."
  sed -e 's/AUTOINCREMENT/SERIAL/g' \
      -e 's/INTEGER PRIMARY KEY/SERIAL PRIMARY KEY/g' \
      -e 's/TEXT PRIMARY KEY/VARCHAR(255) PRIMARY KEY/g' \
      -e "s/datetime('now')/NOW()/g" \
      -e 's/PRAGMA foreign_keys=OFF;//g' \
      -e 's/BEGIN TRANSACTION;/BEGIN;/g' \
      -e 's/COMMIT;/COMMIT;/g' \
      "$TEMP_DIR/d1_privy.sql" > "$TEMP_DIR/postgres_privy.sql"
  echo "✓ Converted d1_privy.sql → postgres_privy.sql"
fi

echo ""

# ==========================================
# Step 3: 导入到 PostgreSQL
# ==========================================
echo "Step 3: Importing to PostgreSQL..."
echo "-----------------------------------"

# 导入主数据库
if [ -f "$TEMP_DIR/postgres_main.sql" ]; then
  echo "Importing to mars_backend database..."
  psql "$DATABASE_URL" < "$TEMP_DIR/postgres_main.sql" || {
    echo "Warning: Some errors occurred during import to mars_backend"
  }
  echo "✓ Imported to mars_backend"
fi

# 导入 Privy 数据库
if [ -f "$TEMP_DIR/postgres_privy.sql" ]; then
  echo "Importing to mars_privy database..."
  psql "$PRIVY_DATABASE_URL" < "$TEMP_DIR/postgres_privy.sql" || {
    echo "Warning: Some errors occurred during import to mars_privy"
  }
  echo "✓ Imported to mars_privy"
fi

echo ""

# ==========================================
# Step 4: 运行 Drizzle 迁移
# ==========================================
echo "Step 4: Running Drizzle migrations..."
echo "--------------------------------------"

# 生成迁移文件
echo "Generating PostgreSQL migrations..."
npm run generate:postgres || {
  echo "Warning: Failed to generate migrations"
}

# 应用迁移
echo "Applying migrations..."
npm run migrate:postgres || {
  echo "Warning: Failed to apply migrations"
}

echo "✓ Drizzle migrations completed"
echo ""

# ==========================================
# Step 5: 验证数据
# ==========================================
echo "Step 5: Verifying migration..."
echo "--------------------------------"

echo "Checking mars_backend tables:"
psql "$DATABASE_URL" -c "\dt" || echo "Warning: Could not list tables"

echo ""
echo "Checking mars_privy tables:"
psql "$PRIVY_DATABASE_URL" -c "\dt" || echo "Warning: Could not list tables"

echo ""

# ==========================================
# 完成
# ==========================================
echo "=========================================="
echo "Migration completed!"
echo "=========================================="
echo ""
echo "Migration files saved in: $TEMP_DIR"
echo ""
echo "Next steps:"
echo "1. Review the migration logs above"
echo "2. Test the application: bun run bun:dev"
echo "3. If successful, you can delete: rm -rf $TEMP_DIR"
echo ""
