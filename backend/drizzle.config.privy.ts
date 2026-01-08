import { defineConfig } from "drizzle-kit";
import * as dotenv from 'dotenv';

dotenv.config();

export default defineConfig({
  schema: "./src/database/privy-schema.ts",
  out: "./drizzle/privy",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.PRIVY_DATABASE_URL!,
  },
});
