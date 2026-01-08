-- Initialize databases for Mars Backend

-- Create Privy database (if not exists)
CREATE DATABASE mars_privy;

-- Grant permissions
GRANT ALL PRIVILEGES ON DATABASE mars_backend TO mars;
GRANT ALL PRIVILEGES ON DATABASE mars_privy TO mars;

-- Switch to mars_backend database
\c mars_backend;

-- Enable required extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- Switch to mars_privy database
\c mars_privy;

-- Enable required extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
