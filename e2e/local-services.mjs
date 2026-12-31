// Integration fixtures use private, randomly mapped ports on a local Docker engine.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const secret = () => randomBytes(24).toString("hex");

export async function until(ready, message) {
  for (let i = 0; i < 300; i++) {
    if (await ready()) return;
    await delay(100);
  }
  assert.fail(message);
}

async function start(image, port, volume, env, check) {
  const endpoint = process.env.DOCKER_HOST ?? docker("context", "inspect", "--format", '{{(index .Endpoints "docker").Host}}');
  assert.match(endpoint, /^unix:\/\//, "Run integration tests on a local Docker engine");
  const id = execFileSync("docker", [
    "run", "--pull=never", "--rm", "-d", "--tmpfs", volume, "-p", "127.0.0.1::" + port,
    ...Object.keys(env).flatMap(name => ["-e", name]), image,
  ], { env: { ...process.env, ...env }, encoding: "utf8" }).trim();
  assert.match(id, /^[0-9a-f]{64}$/);
  const close = () => docker("rm", "--force", "--volumes", id);
  try {
    const address = docker("port", id, port + "/tcp");
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    await until(() => check(id, address), image + " did not start");
    return { address, close };
  } catch (error) {
    close();
    throw error;
  }
}

export async function postgresFixture() {
  const password = secret();
  const pg = await start("pgvector/pgvector:1.0.0-pg19", 5432, "/var/lib/postgresql:rw,size=512m",
    { POSTGRES_PASSWORD: password }, id => {
      try { return docker("exec", id, "pg_isready", "-h", "127.0.0.1").includes("accepting connections"); }
      catch (error) { if (error.status === 1 || error.status === 2) return false; throw error; }
    });
  return { close: pg.close, url: "postgres://postgres:" + password + "@" + pg.address + "/postgres" };
}

export async function storageFixture() {
  const id = secret().slice(0, 18), key = secret();
  const s3 = await start("rustfs/rustfs:1.1.0", 9000, "/data:rw,mode=1777,size=1g",
    { RUSTFS_ACCESS_KEY: id, RUSTFS_SECRET_KEY: key }, async (_, address) => {
      try {
        const res = await fetch("http://" + address + "/health", { redirect: "error", signal: AbortSignal.timeout(1000) });
        await res.body?.cancel();
        return res.ok;
      } catch (error) {
        if (error instanceof TypeError || error.name === "TimeoutError") return false;
        throw error;
      }
    });
  return { close: s3.close, config: { S3_ENDPOINT: "http://" + s3.address, S3_ACCESS_KEY_ID: id, S3_SECRET_ACCESS_KEY: key } };
}
