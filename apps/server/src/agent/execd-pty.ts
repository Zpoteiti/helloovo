import { DEFAULT_EXECD_PORT, type Sandbox } from "@alibaba-group/opensandbox";
import { createDataPlaneHeaders } from "@alibaba-group/opensandbox/internal";
import WebSocket from "ws";
import { z } from "zod";

export interface PtyClient {
  create(cwd: string): Promise<string>;
  socket(id: string, mode: "viewer" | "takeover" | "holder", since?: number): WebSocket;
  status(id: string): Promise<{ running: boolean; output_offset: number }>;
  close(id: string): Promise<void>;
}

/** Use the SDK's data-plane header rules. Neither the URL nor its keys are browser data. */
export async function execdPty(sandbox: Sandbox): Promise<PtyClient> {
  const cfg = sandbox.connectionConfig;
  const ep = await sandbox.getEndpoint(DEFAULT_EXECD_PORT);
  const base = cfg.protocol + "://" + ep.endpoint.replace(/\/$/, "") + "/pty";
  if (cfg.useServerProxy && new URL(base).origin !== new URL(cfg.protocol + "://" + cfg.domain).origin) {
    throw new Error("Invalid terminal proxy origin");
  }
  const headers = createDataPlaneHeaders(cfg.useServerProxy ? cfg.headers : {}, ep.headers, cfg.useServerProxy, cfg.apiKey);
  const request = async (method: string, id?: string, cwd?: string) => {
    const res = await fetch(id ? base + "/" + encodeURIComponent(id) : base, {
      method, redirect: "error", signal: AbortSignal.timeout(12_000),
      headers: { ...headers, "Content-Type": "application/json" }, body: cwd ? JSON.stringify({ cwd }) : undefined,
    });
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 404 && method === "DELETE") return;
      throw Object.assign(new Error("Terminal API returned " + res.status), {
        code: res.status === 404 ? "terminal_gone" : "terminal_unavailable",
      });
    }
    if (method !== "DELETE") return res.json();
    await res.body?.cancel();
  };
  return {
    async create(cwd) {
      const data = await request("POST", undefined, cwd);
      return z.object({ session_id: z.uuid() }).parse(data).session_id;
    },
    async status(id) {
      const data = await request("GET", id);
      return z.object({ running: z.boolean(), output_offset: z.number().int().nonnegative() }).parse(data);
    },
    async close(id) { await request("DELETE", id); },
    socket(id, mode, since) {
      const url = new URL(base + "/" + encodeURIComponent(id) + "/ws");
      url.protocol = cfg.protocol === "https" ? "wss:" : "ws:";
      if (mode === "viewer") url.searchParams.set("mode", "viewer");
      if (mode === "takeover") url.searchParams.set("takeover", "1");
      if (since !== undefined) url.searchParams.set("since", String(since));
      return new WebSocket(url, { headers, maxPayload: 4 * 1024 * 1024, perMessageDeflate: false,
        handshakeTimeout: 12_000, followRedirects: false });
    },
  };
}

export function ptyOutput(frame: Buffer, next: number) {
  const replay = frame[0] === 3;
  if (replay ? frame.length < 9 : frame[0] !== 1 && frame[0] !== 2) return;
  const start = replay ? Number(frame.readBigUInt64BE(1)) : next;
  if (!Number.isSafeInteger(start)) return;
  const offset = Math.max(next, start);
  const data = frame.subarray((replay ? 9 : 1) + offset - start);
  if (data.length) return { data, offset, next: offset + data.length };
}

export const stdin = (text: string) => Buffer.concat([Buffer.of(0), Buffer.from(text)]);
