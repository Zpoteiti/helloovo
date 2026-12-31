import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { config } from "../config.js";
import * as schema from "./schema.js";

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
});

pool.on("error", (error) => {
  console.error("[db] idle pool client error", error);
});

export const db = drizzle(pool, { schema });

export type Database = typeof db;
export type DbSession = Pick<Database, "select" | "insert" | "update" | "delete" | "execute">;

export async function checkDbHealth(): Promise<boolean> {
  try {
    await pool.query("select 1");
    return true;
  } catch {
    return false;
  }
}

export async function closeDb(): Promise<void> {
  await pool.end();
}

export { schema };
