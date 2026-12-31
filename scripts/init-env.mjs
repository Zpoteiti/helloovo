#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const secret = () => randomBytes(32).toString("hex");
const password = secret();
const values = new Map(Object.entries({
  OVO_PUBLIC_BASE_URL: "http://127.0.0.1:8080",
  OVO_TRUST_PROXY: "false",
  POSTGRES_PASSWORD: password,
  DATABASE_URL: "postgres://ovo:" + password + "@postgres:5432/helloovo",
  BETTER_AUTH_SECRET: secret(),
  OVO_ENCRYPTION_KEY: secret(),
  S3_ACCESS_KEY_ID: randomBytes(10).toString("hex"),
  S3_SECRET_ACCESS_KEY: secret(),
  S3_ENDPOINT: "http://s3:9000",
  S3_REGION: "us-east-1",
  S3_FORCE_PATH_STYLE: "true",
}));
const template = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
const result = template.replace(/^([A-Z0-9_]+)=.*$/gm, (line, key) => {
  const value = values.get(key);
  if (value === undefined) return line;
  values.delete(key);
  return key + "=" + value;
});
if (values.size) throw new Error("Incomplete environment template");
try {
  writeFileSync(".env", result, { flag: "wx", mode: 0o600 });
  console.log("Created .env for local Compose. Keep a private backup including the encryption key.");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.error("The existing .env was left unchanged.");
  process.exitCode = 1;
}
