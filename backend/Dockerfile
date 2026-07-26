# ============================================================
# Mars Vaults Substreams - Cloudflare Container
# ============================================================
# This container runs the Substreams Sink to continuously index
# Mars vault events from Solana into PostgreSQL (Neon)
# ============================================================

# Using official Docker Hub images
FROM rust:1.90-slim-bookworm AS builder

# Install dependencies
RUN apt-get update && apt-get install -y \
    pkg-config \
    libssl-dev \
    curl \
    git \
    protobuf-compiler \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build

# Copy Cargo files for dependency caching
# Note: build context is ./container_src when deployed via wrangler
COPY Cargo.toml Cargo.lock ./

# Create dummy main.rs to build dependencies
RUN mkdir -p src && \
    echo "fn main() {}" > src/main.rs && \
    echo "pub fn lib() {}" > src/lib.rs

# Build dependencies (cached layer)
RUN cargo build --release && \
    rm -rf src

# Copy actual source code
COPY src ./src
COPY proto ./proto
COPY build.rs ./

# Build the WASM module
RUN rustup target add wasm32-unknown-unknown && \
    cargo build --target wasm32-unknown-unknown --release

# ============================================================
# Runtime stage - Minimal image
# ============================================================
FROM debian:bookworm-slim

# Install runtime dependencies
RUN apt-get update && apt-get install -y \
    ca-certificates \
    libssl3 \
    curl \
    postgresql-client \
    wget \
    netcat-openbsd \
    coreutils \
    && rm -rf /var/lib/apt/lists/*

# Detect architecture and install appropriate binaries
RUN ARCH=$(uname -m) && \
    if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then \
        SUBSTREAMS_ARCH="arm64"; \
        SINK_ARCH="arm64"; \
    else \
        SUBSTREAMS_ARCH="x86_64"; \
        SINK_ARCH="x86_64"; \
    fi && \
    echo "Installing for architecture: $ARCH (substreams: $SUBSTREAMS_ARCH, sink: $SINK_ARCH)" && \
    # Install substreams CLI v1.16.6
    curl -L "https://github.com/streamingfast/substreams/releases/download/v1.16.6/substreams_linux_${SUBSTREAMS_ARCH}.tar.gz" \
        | tar -xzf - -C /usr/local/bin && \
    chmod +x /usr/local/bin/substreams && \
    # Install substreams-sink-sql v4.7.0
    curl -L "https://github.com/streamingfast/substreams-sink-sql/releases/download/v4.7.0/substreams-sink-sql_Linux_${SINK_ARCH}.tar.gz" \
        | tar -xzf - -C /usr/local/bin && \
    chmod +x /usr/local/bin/substreams-sink-sql

WORKDIR /app

# Copy Substreams package from builder
COPY --from=builder /build/target/wasm32-unknown-unknown/release/*.wasm ./target/wasm32-unknown-unknown/release/

# Copy Substreams configuration and package
# Note: build context is ./container_src when deployed via wrangler
COPY substreams.yaml ./
COPY schema.sql ./
COPY proto/ ./proto/

# ── Secrets are injected at RUNTIME, never baked into image layers ───────────
# Removed 2026-07-26: `COPY .env.substreams* ./`
#
# Why: the glob also matched `.env.substreams.example`, which carried a live
# credential. Anything COPY'd lands in an immutable image layer — deleting it in
# a later layer does NOT remove it, and anyone who can pull the image can read
# it. There was also no `.dockerignore`, so the whole build context (including
# `.env*`, `*.pem`, `.secrets.json`) was shipped to the daemon.
#
# `start-container.sh` already treats /app/.env.substreams as optional (it warns
# and falls through to plain environment variables), so runtime injection is the
# supported path. Provide these as container env / Cloudflare secrets:
#   DATABASE_URL, SUBSTREAMS_API_KEY (or SUBSTREAMS_API_TOKEN),
#   SUBSTREAMS_ENDPOINT, START_BLOCK, OUTPUT_MODULE
# If you must use a file, bind-mount it at /app/.env.substreams at run time.
#
# See also: backend/.dockerignore and backend/container_src/.dockerignore

# Copy container startup script
COPY start-container.sh ./start-container.sh
RUN chmod +x start-container.sh

# Expose health check port
EXPOSE 9102

# Accept non-sensitive build arguments from wrangler.toml [containers.image_vars]
ARG RUST_LOG=debug
ARG SUBSTREAMS_ENDPOINT=mainnet.sol.streamingfast.io:443
ARG START_BLOCK=376601697
ARG OUTPUT_MODULE=map_vault_events

# Run as non-root user
# NOTE: the `chmod 600 /app/.env.substreams` that used to be here was dropped
# together with the COPY above — the file no longer exists at build time, and
# chmod on a missing path would fail the build.
RUN useradd -m -u 1000 substreams && \
    chown -R substreams:substreams /app
USER substreams

# Set non-sensitive environment variables from build args
ENV RUST_LOG=${RUST_LOG}
ENV SUBSTREAMS_ENDPOINT=${SUBSTREAMS_ENDPOINT}
ENV START_BLOCK=${START_BLOCK}
ENV OUTPUT_MODULE=${OUTPUT_MODULE}

# Sensitive data (DATABASE_URL, API keys) should be provided at runtime
# via Cloudflare secrets or container environment injection

# Start the container with monitoring and health check
CMD ["./start-container.sh"]
