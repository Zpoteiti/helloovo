import { describe, expect, it, vi } from "vitest";

vi.mock("../src/db/index.js", async () => {
  const { createSimpleSelectDb } = await import("./helpers/mock-db.js");
  return {
    db: createSimpleSelectDb(() => [{ storagePrefix: "users/u1/workspace" }]),
  };
});

import {
  consumeTransferTicketAsync,
  issueTransferTicketAsync,
} from "../src/mcp/transfer-tickets.js";
import { executeFileTransfer } from "../src/agent/file-transfer.js";
import { FROZEN_TOOL_NAMES } from "../src/agent/tools.js";
import { PermissionEngine } from "../src/security/permission-engine.js";
import { InMemoryWorkspaceStorage } from "./helpers/memory-storage.js";

describe("cross-device file_transfer & tickets", () => {
  it("enforces single-use, device binding, and direction binding on transfer tickets", async () => {
    const ticket = await issueTransferTicketAsync({
      deviceId: "dev-a",
      direction: "download",
      storageKey: "users/u1/workspace/a.txt",
    });
    expect(await consumeTransferTicketAsync(ticket, "dev-b", "download")).toBeNull();
    // GETDEL consumes on first read (even mismatch); issue fresh tickets for each check.
    const ticket2 = await issueTransferTicketAsync({
      deviceId: "dev-a",
      direction: "download",
      storageKey: "users/u1/workspace/a.txt",
    });
    expect(await consumeTransferTicketAsync(ticket2, "dev-a", "upload")).toBeNull();
    const ticket3 = await issueTransferTicketAsync({
      deviceId: "dev-a",
      direction: "download",
      storageKey: "users/u1/workspace/a.txt",
    });
    const ok = await consumeTransferTicketAsync(ticket3, "dev-a", "download");
    expect(ok?.storageKey).toBe("users/u1/workspace/a.txt");
    expect(await consumeTransferTicketAsync(ticket3, "dev-a", "download")).toBeNull();
  });

  it("exposes file_transfer as a single frozen write tool (replacing skill)", () => {
    expect(FROZEN_TOOL_NAMES).toContain("file_transfer");
    expect(FROZEN_TOOL_NAMES).not.toContain("skill");
    const engine = new PermissionEngine();
    expect(engine.evaluate({ mode: "plan", toolName: "file_transfer" }).verdict).toBe("deny");
    expect(engine.evaluate({ mode: "build", toolName: "file_transfer" }).verdict).toBe("allow");
  });

  it("rejects an invalid source or destination before resolving devices or reading storage", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const read = vi.spyOn(storage, "read");
    const resolveDevice = vi.fn();
    for (const bad of ["", " ", "server", "sandbox"]) {
      for (const [src_device, dst_device] of [[bad, "cloud"], ["laptop", bad]]) {
        await expect(executeFileTransfer(
          { userId: "u1", runId: "r", workspacePrefix: "ws", storage },
          { src_device, dst_device, src_path: "a", dst_path: "b" },
          { resolveDevice },
        )).rejects.toMatchObject({ code: "validation_error" });
      }
    }
    expect(read).not.toHaveBeenCalled();
    expect(resolveDevice).not.toHaveBeenCalled();
  });

  it("handles cloud->cloud copy/move, cloud->device batch pull, device->cloud batch push, and device->device relay cleanup", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const prefix = "users/u1/workspace";
    await storage.write(`${prefix}/.ovo/skills/blender/SKILL.md`, "# Blender");
    await storage.write(`${prefix}/.ovo/skills/blender/scripts/run.py`, "print(42)");

    // 1. cloud -> cloud copy & move
    const s2s = await executeFileTransfer(
      { userId: "u1", runId: "r1", workspacePrefix: prefix, storage },
      { src_device: "cloud", src_path: ".ovo/skills/blender", dst_device: "cloud", dst_path: "backup/blender" },
    );
    expect(s2s.transferredFiles).toBe(2);
    expect(s2s).toMatchObject({ src_device: "cloud", dst_device: "cloud" });
    expect(await storage.exists(`${prefix}/backup/blender/scripts/run.py`)).toBe(true);

    // 2. cloud -> device batched pull
    const callDevice = vi.fn(async (_deviceId: string, tool: string, args: Record<string, unknown>) => {
      if (tool === "file_pull_batch") {
        const items = args.items as Array<{ relPath: string }>;
        return { content: [{ type: "text", text: JSON.stringify({ transferredFiles: items.length, transferredBytes: _deviceId === "dev-a" ? 18 : 10 }) }] };
      }
      if (tool === "file_manifest") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                kind: "dir",
                totalBytes: 10,
                files: [{ relPath: "out.txt", size: 10 }],
              }),
            },
          ],
        };
      }
      if (tool === "file_push_batch") {
        const items = args.items as Array<{ ticket: string; relPath: string }>;
        for (const item of items) {
          const rec = await consumeTransferTicketAsync(item.ticket, "dev-a", "upload");
          if (rec) await storage.write(rec.storageKey, "relay-data");
        }
        return { content: [{ type: "text", text: JSON.stringify({ transferredFiles: items.length, transferredBytes: 10 }) }] };
      }
      return {};
    });

    const resolveDevice = vi.fn(async (_u: string, target: string) => ({
      deviceId: target === "laptop" ? "dev-a" : "dev-b",
      name: target,
    }));

    const s2d = await executeFileTransfer(
      { userId: "u1", runId: "r1", workspacePrefix: prefix, storage },
      { src_device: "cloud", src_path: ".ovo/skills/blender", dst_device: "laptop", dst_path: "./blender" },
      { callDevice, resolveDevice },
    );
    expect(s2d.transferredFiles).toBe(2);
    expect(callDevice).toHaveBeenCalledWith("dev-a", "file_pull_batch", expect.objectContaining({ kind: "dir" }));

    // 3. device -> cloud batched push
    const d2s = await executeFileTransfer(
      { userId: "u1", runId: "r1", workspacePrefix: prefix, storage },
      { src_device: "laptop", src_path: "./out", dst_device: "cloud", dst_path: "from-laptop" },
      { callDevice, resolveDevice },
    );
    expect(d2s.transferredFiles).toBe(1);
    expect(await storage.exists(`${prefix}/from-laptop/out.txt`)).toBe(true);

    // 4. device A -> device B relay cleans up temp S3 objects
    const d2d = await executeFileTransfer(
      { userId: "u1", runId: "r1", workspacePrefix: prefix, storage },
      { src_device: "laptop", src_path: "./out", dst_device: "desktop", dst_path: "./in" },
      { callDevice, resolveDevice },
    );
    expect(d2d.transferredFiles).toBe(1);
    expect(d2d.transferredBytes).toBe(10);
    const leftover = await storage.list("transfers/r1");
    expect(leftover).toHaveLength(0);

    // Reject device-source move
    await expect(
      executeFileTransfer(
        { userId: "u1", runId: "r1", workspacePrefix: prefix, storage },
        { src_device: "laptop", src_path: "./out", dst_device: "cloud", dst_path: "x", mode: "move" },
        { callDevice, resolveDevice },
      ),
    ).rejects.toThrow(/move/);
  });
});
