import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./src/database/privy-schema.ts",
  out: "./drizzle/privy",
  dialect: "sqlite",
  driver: "d1-http",
  dbCredentials: {
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,
    databaseId: process.env.CLOUDFLARE_D1_PRIVY_DATABASE_ID!,
    token: process.env.CLOUDFLARE_API_TOKEN!,
  },
});
