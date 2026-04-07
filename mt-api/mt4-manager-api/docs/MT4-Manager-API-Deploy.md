# MT4 Manager API — Deployment Guide

This document explains how to obtain the MT4 Manager API DLL, set up the Windows environment, and run or containerize the `mt4-manager-api` gRPC service.

---

## Table of Contents

1. [Prerequisites](#prerequisites)
2. [Obtaining the DLL](#obtaining-the-dll)
3. [Windows Test Server](#windows-test-server)
4. [Copying the DLL to the Linux/Docker Host](#copying-the-dll-to-the-linuxdocker-host)
5. [Environment Variables](#environment-variables)
6. [Running Locally with Python](#running-locally-with-python)
7. [Docker Deployment](#docker-deployment)
8. [Wine-based Linux Deployment](#wine-based-linux-deployment)
9. [Known Limitations](#known-limitations)

---

## Prerequisites

| Requirement | Detail |
|-------------|--------|
| MT4 Administrator terminal | Must be installed and licensed on a Windows machine |
| Manager account | A manager login/password configured on the MT4 server |
| MT4 Server access | IP:port of the MT4 trading server (default port 443) |
| Python 3.11+ | For running the gRPC service |
| Docker | For containerized deployment |

---

## Obtaining the DLL

> **The DLL is NOT available as a standalone download from MetaQuotes.**

The `mtmanapi.dll` (32-bit) and `mtmanapi64.dll` (64-bit) are distributed **exclusively with the MT4 Administrator terminal** and are updated automatically via the server's LiveUpdate mechanism.

**Steps to obtain the DLL:**

1. Install the MT4 Administrator terminal on the Windows server (see [Windows Test Server](#windows-test-server) below).
2. After installation and login, the DLL will appear at:
   ```
   C:\Program Files (x86)\MetaTrader 4 Administrator\api\mtmanapi.dll
   C:\Program Files (x86)\MetaTrader 4 Administrator\api\mtmanapi64.dll
   C:\Program Files (x86)\MetaTrader 4 Administrator\api\MT4ManagerAPI.h
   ```
3. Copy `mtmanapi.dll` (or `mtmanapi64.dll`) to the machine running the gRPC service.

**Which version to use:**
- Use `mtmanapi.dll` (32-bit) — **recommended** — full API including mail/news functions.
- Use `mtmanapi64.dll` only if your host is 64-bit only; note that the following functions are **missing**: `MailsRequest`, `MailSend`, `NewsSend`, `NewsGet`, `NewsTopicGet`, `NewsBodyGet`.

---

## Windows Test Server

The project has a pre-configured Windows test server:

| Item | Value |
|------|-------|
| **Hostname** | `ec2-13-215-220-114.ap-southeast-1.compute.amazonaws.com` |
| **Username** | `Administrator` |
| **RDP file** | `docs/mt4-test-server.rdp` |
| **Platform** | AWS EC2, ap-southeast-1 (Singapore) |

**Connect via RDP (macOS):**
```bash
open docs/mt4-test-server.rdp
# or use Microsoft Remote Desktop from the Mac App Store
```

Once connected to the Windows server, you can find the DLL at the MT4 Administrator installation directory.

---

## Copying the DLL to the Linux/Docker Host

After retrieving `mtmanapi.dll` from the Windows server:

```bash
# Example: SCP from Windows via a jump or direct path
# (Copy the file manually via RDP clipboard, or use an S3 bucket / shared drive)

# Place the DLL in the api/ directory of this project
cp mtmanapi.dll /path/to/mt4-manager-api/api/
```

The `Dockerfile` and server code expect the DLL at:
```
mt4-manager-api/api/mtmanapi.dll
```

---

## Environment Variables

Configure a `.env` file or set these environment variables before running:

| Variable | Required | Example | Description |
|----------|----------|---------|-------------|
| `MT4_SERVER` | ✅ | `192.168.1.1:443` | MT4 trading server address and port |
| `MT4_MANAGER_LOGIN` | ✅ | `1000` | Manager account login number |
| `MT4_MANAGER_PASSWORD` | ✅ | `secretpassword` | Manager account password |
| `GRPC_PORT` | ❌ | `50051` | gRPC server port (default: 50051) |
| `API_KEY` | ❌ | `my-api-key` | Static API key for gRPC auth (if enabled) |
| `POOL_SIZE` | ❌ | `5` | Number of manager interface connections in pool |
| `LOG_LEVEL` | ❌ | `INFO` | Python logging level |
| `MT4_DLL_PATH` | ❌ | `./api/mtmanapi.dll` | Override default DLL path |

Example `.env`:
```env
MT4_SERVER=ec2-13-215-220-114.ap-southeast-1.compute.amazonaws.com:443
MT4_MANAGER_LOGIN=100
MT4_MANAGER_PASSWORD=YourManagerPassword
GRPC_PORT=50051
POOL_SIZE=3
```

---

## Running Locally with Python

**Requirements:** Windows or Wine (see [Wine section](#wine-based-linux-deployment)), Python 3.11+, `uv`.

```bash
cd mt4-manager-api/

# Install dependencies
uv sync

# Generate protobuf stubs (if not already done)
bash gen.sh

# Run the gRPC server
uv run python server/server.py
```

The server listens on `0.0.0.0:50051` by default.

**Testing the connection:**
```bash
# Using grpcurl
grpcurl -plaintext -H "x-api-key: your-key" \
  -d '{}' localhost:50051 mt4.MT4Service/GetServerTime
```

---

## Docker Deployment

Build and run the container:

```bash
# Build
docker build -t mt4-manager-api:latest .

# Run
docker run -d \
  --name mt4-manager-api \
  -p 50051:50051 \
  -e MT4_SERVER="your-server:443" \
  -e MT4_MANAGER_LOGIN="100" \
  -e MT4_MANAGER_PASSWORD="password" \
  -v $(pwd)/api:/app/api \
  mt4-manager-api:latest
```

> **Important:** Mount the `api/` directory containing `mtmanapi.dll` into the container at `/app/api/`.

**Using Docker Compose:**

Add to `docker-compose/docker-compose.yml`:
```yaml
services:
  mt4-manager-api:
    build: ../mt-api/mt4-manager-api
    ports:
      - "50051:50051"
    environment:
      MT4_SERVER: "your-server:443"
      MT4_MANAGER_LOGIN: "100"
      MT4_MANAGER_PASSWORD: "password"
    volumes:
      - ./api/mtmanapi.dll:/app/api/mtmanapi.dll:ro
    restart: unless-stopped
```

---

## Wine-based Linux Deployment

The `mtmanapi.dll` is a Windows DLL. On Linux, it requires Wine:

```bash
# Install Wine (Ubuntu/Debian)
sudo apt-get install wine32 wine64

# The Python ctypes loader will use Wine automatically if configured.
# Set WINEPREFIX if needed:
export WINEPREFIX=$HOME/.wine_mt4
wine wineboot --init
```

The `Dockerfile` in this project includes Wine setup if deploying on Linux. The DLL is loaded via Python `ctypes` with the Wine bridge layer.

---

## Known Limitations

| Limitation | Detail |
|------------|--------|
| **Windows-only DLL** | `mtmanapi.dll` is a native Win32 DLL — requires Wine or a Windows host |
| **64-bit DLL missing mail** | `mtmanapi64.dll` lacks: `MailsRequest`, `MailSend`, `NewsSend`, `NewsGet`, `NewsTopicGet`, `NewsBodyGet` |
| **Single-threaded DLL** | The Manager API is not thread-safe; use the connection pool (`connection_pool.py`) to manage concurrent access |
| **Connection limit** | Each `CManagerInterface` instance is one TCP connection; pool size should be ≤ configured manager session limit on MT4 server |
| **Pumping blocks** | A connection in pumping or dealing mode cannot issue direct DB requests; use separate pooled connections for each mode |
| **Ping required** | Call `Ping()` periodically (every ~30s) to keep the connection alive; implement reconnect logic on `IsConnected() == false` |
| **Port 443** | Default MT4 server port is 443 (not HTTPS); most firewalls allow it outbound |
| **LiveUpdate** | If the MT4 server updates via LiveUpdate, the DLL version on the server may change; update your local copy accordingly |
