# Standalone Server Quick Start Guide

## Prerequisites

### 1. Install Bun

```bash
# macOS
curl -fsSL https://bun.sh/install | bash

# After install, reload shell or run:
source ~/.bashrc  # or ~/.zshrc
```

### 2. Install Dependencies

```bash
cd /Users/jong-un/mullet-projects/backend
bun install
```

## Configuration

### 1. Create Environment File

```bash
# Copy the example file
cp .env.example .env

# Edit .env and fill in ALL required values
# CRITICAL: Update these secrets from wrangler.toml:
# - DATABASE_URL
# - PRIVY_DATABASE_URL  
# - REDIS_URL
# - PRIVY_APP_SECRET
# - TRON_OKX_SPONSOR_PRIVATE_KEY
# - All API keys and RPC URLs
```

### 2. Environment Variables Reference

See `.env.example` for all variables. Key ones:

- `DATABASE_URL` - PostgreSQL connection string
- `PRIVY_DATABASE_URL` - Privy database connection string
- `REDIS_URL` - Redis connection string
- `PRIVY_APP_SECRET` - Privy authentication secret
- `HELIUS_API_KEY` - Solana RPC API key
- `TRON_OKX_SPONSOR_PRIVATE_KEY` - TRON gas sponsorship private key

## Docker Deployment (Recommended)

### 1. Start All Services

```bash
# Start PostgreSQL + Redis + Backend
npm run docker:up

# Or directly:
docker-compose -f docker-compose.standalone.yml up -d
```

### 2. Check Logs

```bash
# View backend logs
npm run docker:logs

# View all services
docker-compose -f docker-compose.standalone.yml logs -f
```

### 3. Stop Services

```bash
npm run docker:down
```

### 4. Database Initialization

The PostgreSQL databases are automatically created on first run via `scripts/init-databases.sql`.

To run migrations:

```bash
# Wait for containers to be healthy, then:
npm run migrate:postgres
```

## Local Development (Without Docker)

### 1. Setup Local PostgreSQL

```bash
# Install PostgreSQL (macOS)
brew install postgresql@16

# Start PostgreSQL
brew services start postgresql@16

# Create databases
psql postgres -f scripts/init-databases.sql
```

### 2. Setup Local Redis

```bash
# Install Redis (macOS)
brew install redis

# Start Redis
brew services start redis
```

### 3. Update .env File

```env
DATABASE_URL=postgresql://mars:mars_password@localhost:5432/mars_backend
PRIVY_DATABASE_URL=postgresql://mars:mars_password@localhost:5432/mars_privy
REDIS_URL=redis://localhost:6379
```

### 4. Start Development Server

```bash
# Run with auto-reload
npm run bun:dev

# Or without reload:
npm run bun:start
```

Server will start on http://localhost:3000

## Testing

### 1. Health Check

```bash
curl http://localhost:3000/health
```

Expected response:

```json
{
  "status": "ok",
  "timestamp": "2025-01-13T12:00:00.000Z",
  "uptime": 123.456,
  "version": "1.0.0"
}
```

### 2. Test API Endpoints

```bash
# Test deposits endpoint
curl -H "Authorization: Bearer $KEY" http://localhost:3000/api/v1/deposits/pending

# Test cache status
curl -H "Authorization: Bearer $KEY" http://localhost:3000/v1/api/cache/status
```

## Monitoring

### 1. Check Cron Jobs

Cron jobs run automatically:

- Every 1 minute: Auto bridge processing + order status check
- Every 2 minutes: TRON bridge processing

Check logs for cron execution:

```bash
docker-compose -f docker-compose.standalone.yml logs -f backend | grep "Cron"
```

### 2. Database Connection

```bash
# Connect to PostgreSQL (Docker)
docker-compose -f docker-compose.standalone.yml exec postgres psql -U mars -d mars_backend

# Or use pgAdmin
# Open http://localhost:5050 (only when started with --profile debug)
```

### 3. Redis CLI

```bash
# Connect to Redis (Docker)
docker-compose -f docker-compose.standalone.yml exec redis redis-cli

# Check keys
> KEYS *

# Get value
> GET some_key
```

## Data Migration from Cloudflare

### 1. Export D1 Data

```bash
# Export main database
wrangler d1 export D1_DATABASE --output=d1_main.sql

# Export Privy database
wrangler d1 export D1_PRIVY_DATABASE --output=d1_privy.sql
```

### 2. Convert SQLite to PostgreSQL

```bash
# Install converter (if needed)
npm install -g sqlite-to-postgres

# Convert schemas
sqlite-to-postgres d1_main.sql > postgres_main.sql
sqlite-to-postgres d1_privy.sql > postgres_privy.sql
```

### 3. Import to PostgreSQL

```bash
# Import main database
psql $DATABASE_URL < postgres_main.sql

# Import Privy database
psql $PRIVY_DATABASE_URL < postgres_privy.sql
```

### 4. Run Drizzle Migrations

```bash
# Generate migrations
npm run generate:postgres

# Apply migrations
npm run migrate:postgres
```

## Troubleshooting

### Database Connection Error

```
Error: connect ECONNREFUSED
```

**Solution**: Check if PostgreSQL is running:

```bash
docker-compose -f docker-compose.standalone.yml ps postgres
# Or for local: brew services list
```

### Redis Connection Error

```
Error: Redis connection to localhost:6379 failed
```

**Solution**: Check if Redis is running:

```bash
docker-compose -f docker-compose.standalone.yml ps redis
# Or for local: brew services list
```

### Port Already in Use

```
Error: listen EADDRINUSE: address already in use :::3000
```

**Solution**: 

```bash
# Find process using port 3000
lsof -i :3000

# Kill the process
kill -9 <PID>
```

### Missing Environment Variables

```
Error: Missing required environment variable: DATABASE_URL
```

**Solution**: Check `.env` file exists and contains all required variables from `.env.example`

## Useful Commands

```bash
# View all running containers
docker-compose -f docker-compose.standalone.yml ps

# Restart backend only
docker-compose -f docker-compose.standalone.yml restart backend

# Rebuild backend image
docker-compose -f docker-compose.standalone.yml build backend

# Clean everything (WARNING: deletes data)
docker-compose -f docker-compose.standalone.yml down -v

# Check backend container health
docker inspect <container_id> | grep Health -A 10

# Execute command in running container
docker-compose -f docker-compose.standalone.yml exec backend sh
```

## Production Deployment

### Option 1: Docker on Server

```bash
# On server:
git clone <repo>
cd backend
cp .env.example .env
# Edit .env with production values

# Start services
docker-compose -f docker-compose.standalone.yml up -d

# Setup nginx reverse proxy (optional)
# nginx.conf:
# location /api {
#   proxy_pass http://localhost:3000;
# }
```

### Option 2: PM2 (Process Manager)

```bash
# Install PM2
npm install -g pm2

# Start with PM2
pm2 start bun --name "mars-backend" -- run src/server.ts

# Auto-restart on reboot
pm2 startup
pm2 save
```

### Option 3: Systemd Service

```bash
# Create /etc/systemd/system/mars-backend.service
[Unit]
Description=Mars Backend Server
After=network.target

[Service]
Type=simple
User=mars
WorkingDirectory=/opt/mars-backend
ExecStart=/usr/local/bin/bun run src/server.ts
Restart=on-failure

[Install]
WantedBy=multi-user.target

# Enable and start
sudo systemctl enable mars-backend
sudo systemctl start mars-backend
```

## Performance Tuning

### PostgreSQL

```sql
-- In postgresql.conf:
max_connections = 100
shared_buffers = 256MB
effective_cache_size = 1GB
maintenance_work_mem = 64MB
```

### Redis

```conf
# In redis.conf:
maxmemory 512mb
maxmemory-policy allkeys-lru
```

### Bun Server

```typescript
// In src/server.ts:
Bun.serve({
  port: 3000,
  fetch: app.fetch,
  maxRequestBodySize: 1024 * 1024 * 10, // 10MB
})
```

## Security Checklist

- [ ] Change default PostgreSQL password
- [ ] Use strong Redis password
- [ ] Restrict PostgreSQL/Redis to localhost (or use firewall)
- [ ] Enable SSL/TLS for database connections
- [ ] Rotate API keys regularly
- [ ] Use environment variables for ALL secrets
- [ ] Enable rate limiting on API endpoints
- [ ] Monitor access logs
- [ ] Setup automated backups

## Need Help?

1. Check logs: `npm run docker:logs`
2. Review error messages carefully
3. Verify all environment variables are set
4. Ensure all services are healthy: `docker-compose ps`
5. Check network connectivity between services
6. Refer to MIGRATION_TO_STANDALONE.md for architecture details
