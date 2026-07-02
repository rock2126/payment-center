import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: ['./src/database/privy-schema.ts', './src/database/safeheron-schema.ts', './src/database/schema.ts'],
  out: './drizzle/safeheron',
  dialect: 'sqlite',
  driver: 'd1-http',
  dbCredentials: {
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,
    databaseId: process.env.D1_SAFEHERON_DATABASE_ID!,
    token: process.env.CLOUDFLARE_API_TOKEN!,
  },
});
