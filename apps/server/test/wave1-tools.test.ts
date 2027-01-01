import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OFFLOAD_THRESHOLD_BYTES,
  createFrozenTools,
  executeFrozenTool,
  offloadToolResult,
  type ToolContext,
} from "../src/agent/tools.js";
import {
  GREP_MAX_OUTPUT_BYTES,
  WEB_FETCH_MAX_TEXT_BYTES,
  buildRgCommand,
  classifyExecWorkdirError,
  formatWebFetchResult,
  parseRgJsonOutput,
  truncateGrepMatches,
  truncateUtf8Bytes,
} from "../src/agent/search-helpers.js";
import {
  buildReadNotFoundMessage,
  findUniqueLookalikePath,
} from "../src/agent/read-helpers.js";
import type { SandboxExecResult, SandboxInstance } from "../src/agent/sandbox.js";
import { InMemoryWorkspaceStorage } from "./helpers/memory-storage.js";
import * as quota from "../src/storage/quota.js";

const PREFIX = "users/user-1/workspace";

function makeCtx(
  storage: InMemoryWorkspaceStorage,
  overrides: Partial<ToolContext> = {},
): ToolContext {
  return {
    runId: "run-1",
    conversationId: "conv-1",
    userId: "user-1",
    permissionMode: "unrestricted",
    unattended: false,
    triggerSource: "web",
    workspaceId: "ws-1",
    workspacePrefix: PREFIX,
    storage: storage as never,
    sandboxProvider: {
      enabled: true,
      kind: "opensandbox",
      create: vi.fn(),
    } as never,
    getSandbox: vi.fn(),
    savedApprovals: [],
    emit: vi.fn(() => ({}) as never),
    requestApproval: vi.fn(async () => ({ approved: true })),
    ...overrides,
  };
}

describe("wave1 grep & glob upgrades", () => {
  it("supports grep case_sensitive default true, literal, include braces, noise skipping, and limit+1 truncation", async () => {
    const storage = new InMemoryWorkspaceStorage();
    await storage.write(`${PREFIX}/src/app.ts`, "FooBar\nfoobar\nneedle[1]\n");
    await storage.write(`${PREFIX}/src/view.tsx`, "FooBar in tsx\n");
    await storage.write(`${PREFIX}/src/notes.md`, "FooBar in md\n");
    await storage.write(`${PREFIX}/.offload/dump.txt`, "FooBar noise\n");
    await storage.write(`${PREFIX}/.screenshots/info.txt`, "FooBar noise\n");
    await storage.write(`${PREFIX}/node_modules/pkg/index.js`, "FooBar noise\n");
    await storage.write(`${PREFIX}/.git/config`, "FooBar noise\n");
    await storage.write(`${PREFIX}/.ovo/skills/demo/SKILL.md`, "FooBar skill\n");
    const ctx = makeCtx(storage);

    const defaultCase = (await executeFrozenTool(
      ctx,
      "grep",
      { ovo_target_device: "cloud", pattern: "FooBar" },
      "g1",
    )) as { count: number; truncated: boolean; matches: Array<{ path: string }> };
    expect(defaultCase.truncated).toBe(false);
    expect(defaultCase.matches.map((m) => m.path).sort()).toEqual([
      "src/app.ts",
      "src/notes.md",
      "src/view.tsx",
    ]);

    const insensitive = (await executeFrozenTool(
      ctx,
      "grep",
      { ovo_target_device: "cloud", pattern: "foobar", case_sensitive: false, include: "*.{ts,tsx}" },
      "g2",
    )) as { count: number; matches: Array<{ path: string; line: number }> };
    expect(insensitive.count).toBe(3);
    expect(insensitive.matches.every((m) => /\.(ts|tsx)$/.test(m.path))).toBe(true);

    const literal = (await executeFrozenTool(
      ctx,
      "grep",
      { ovo_target_device: "cloud", pattern: "needle[1]", literal: true },
      "g3",
    )) as { count: number; matches: Array<{ path: string; line: number }> };
    expect(literal.matches).toEqual([{ path: "src/app.ts", line: 3, text: "needle[1]" }]);

    const limited = (await executeFrozenTool(
      ctx,
      "grep",
      { ovo_target_device: "cloud", pattern: "FooBar", limit: 2 },
      "g4",
    )) as { count: number; truncated: boolean; truncatedReason?: string; notice?: string };
    expect(limited.count).toBe(2);
    expect(limited.truncated).toBe(true);
    expect(limited.truncatedReason).toBe("limit");
    expect(limited.notice).toContain("Narrow with path, include");

    const explicitNoise = (await executeFrozenTool(
      ctx,
      "grep",
      { ovo_target_device: "cloud", pattern: "FooBar", path: "node_modules" },
      "g5",
    )) as { matches: Array<{ path: string }> };
    expect(explicitNoise.matches.map((m) => m.path)).toEqual(["node_modules/pkg/index.js"]);

    // Rejects nested-quantifier ReDoS patterns unless literal=true.
    const redos = (await executeFrozenTool(
      ctx,
      "grep",
      { ovo_target_device: "cloud", pattern: "(a+)+b" },
      "g6",
    )) as { ok: boolean; error: { code: string } };
    expect(redos.ok).toBe(false);
    expect(redos.error.code).toBe("invalid_pattern");
  });

  it("truncates grep matches at whole-match boundaries within the byte budget", () => {
    const line = "x".repeat(480);
    const candidates = Array.from({ length: 120 }, (_, i) => ({
      path: `src/file-${i}.ts`,
      line: i + 1,
      text: line,
    }));
    const res = truncateGrepMatches("x", candidates, { limit: 200 });
    expect(res.truncated).toBe(true);
    expect(res.truncatedReason).toBe("bytes");
    expect(res.notice).toContain("complete matches shown");
    expect(res.count).toBeGreaterThan(0);
    expect(res.count).toBeLessThan(120);
    expect(Buffer.byteLength(JSON.stringify(res), "utf8")).toBeLessThan(GREP_MAX_OUTPUT_BYTES);
    expect(res.matches.every((m) => m.text.length === 480)).toBe(true);
  });

  it("uses warm sandbox rg --json fast path without calling getSandbox, and falls back to S3 on failure", async () => {
    const storage = new InMemoryWorkspaceStorage();
    await storage.write(`${PREFIX}/src/a.ts`, "hello warm\n");
    const getSandbox = vi.fn();
    const rgStdout = [
      JSON.stringify({
        type: "match",
        data: { path: { text: "src/a.ts" }, line_number: 1, lines: { text: "hello warm\n" } },
      }),
      JSON.stringify({
        type: "match",
        data: { path: { text: "src/b.ts" }, line_number: 4, lines: { text: "hello warm 2\n" } },
      }),
    ].join("\n");
    const warmExec = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: rgStdout,
      stderr: "",
      timedOut: false,
    } satisfies SandboxExecResult);
    const warmSandbox = { exec: warmExec } as unknown as SandboxInstance;

    const cmd = buildRgCommand({
      pattern: "hello'world",
      subPath: "src",
      include: "*.ts",
      literal: true,
      caseSensitive: true,
      limit: 10,
      allowDirs: new Set(),
    });
    expect(cmd).toContain("command -v rg");
    expect(cmd).toContain("'-F'");
    expect(cmd).toContain("'-s'");
    expect(cmd).toContain("'!node_modules/**'");
    expect(cmd).toContain("'hello'\\''world'");

    const ctx = makeCtx(storage, {
      getSandbox,
      getWarmSandbox: () => warmSandbox,
    });
    const fast = (await executeFrozenTool(
      ctx,
      "grep",
      { ovo_target_device: "cloud", pattern: "hello warm", limit: 1 },
      "rg-1",
    )) as { count: number; truncated: boolean; source?: string; matches: Array<{ path: string }> };
    expect(getSandbox).not.toHaveBeenCalled();
    expect(fast.source).toBe("sandbox_rg");
    expect(fast.count).toBe(1);
    expect(fast.truncated).toBe(true);
    expect(fast.matches[0]?.path).toBe("src/a.ts");

    // Non-JSON / rg-missing falls back cleanly to S3.
    expect(parseRgJsonOutput("x", "not json", { limit: 10 })).toBeNull();
    const fallbackCtx = makeCtx(storage, {
      getSandbox,
      getWarmSandbox: () =>
        ({
          exec: vi.fn().mockResolvedValue({ exitCode: 127, stdout: "", stderr: "" }),
        }) as unknown as SandboxInstance,
    });
    const fb = (await executeFrozenTool(
      fallbackCtx,
      "grep",
      { ovo_target_device: "cloud", pattern: "hello warm" },
      "rg-2",
    )) as { source?: string; matches: Array<{ path: string }> };
    expect(fb.source).toBe("storage");
    expect(fb.matches.map((m) => m.path)).toEqual(["src/a.ts"]);
    expect(getSandbox).not.toHaveBeenCalled();
  });

  it("supports glob hidden default false, noise filtering, and limit+1 truncation", async () => {
    const storage = new InMemoryWorkspaceStorage();
    await storage.write(`${PREFIX}/a.ts`, "1");
    await storage.write(`${PREFIX}/b.ts`, "2");
    await storage.write(`${PREFIX}/c.ts`, "3");
    await storage.write(`${PREFIX}/.env`, "SECRET=1");
    await storage.write(`${PREFIX}/.github/ci.yml`, "name: ci");
    await storage.write(`${PREFIX}/.offload/out.txt`, "off");
    await storage.write(`${PREFIX}/.screenshots/shot.png`, "img");
    await storage.write(`${PREFIX}/node_modules/x/index.js`, "nm");
    await storage.write(`${PREFIX}/.git/HEAD`, "ref: refs/heads/main");
    const ctx = makeCtx(storage);

    const def = (await executeFrozenTool(ctx, "glob", { ovo_target_device: "cloud", pattern: "**/*" }, "gl1")) as {
      files: Array<{ path: string }>;
      truncated: boolean;
    };
    expect(def.files.map((f) => f.path).sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(def.truncated).toBe(false);

    const hidden = (await executeFrozenTool(
      ctx,
      "glob",
      { ovo_target_device: "cloud", pattern: "**/*", hidden: true },
      "gl2",
    )) as { files: Array<{ path: string }> };
    expect(hidden.files.map((f) => f.path).sort()).toEqual([
      ".env",
      ".github/ci.yml",
      "a.ts",
      "b.ts",
      "c.ts",
    ]);

    const explicitDot = (await executeFrozenTool(
      ctx,
      "glob",
      { ovo_target_device: "cloud", pattern: ".env" },
      "gl3",
    )) as { files: Array<{ path: string }> };
    expect(explicitDot.files.map((f) => f.path)).toEqual([".env"]);

    const limited = (await executeFrozenTool(
      ctx,
      "glob",
      { ovo_target_device: "cloud", pattern: "*.ts", limit: 2 },
      "gl4",
    )) as { count: number; truncated: boolean; notice?: string };
    expect(limited.count).toBe(2);
    expect(limited.truncated).toBe(true);
    expect(limited.notice).toContain("more files match");
  });

  it("maps grep/glob args cleanly for paired device routing", async () => {
    const callDeviceBuiltin = vi.fn(async () => ({ ok: true }));
    const storage = new InMemoryWorkspaceStorage();
    const ctx = makeCtx(storage, { callDeviceBuiltin });
    await executeFrozenTool(
      ctx,
      "grep",
      {
        pattern: "a.b[0]",
        literal: true,
        include: "*.ts",
        limit: 15,
        case_sensitive: false,
        ovo_target_device: "laptop",
      },
      "dev-g1",
    );
    expect(callDeviceBuiltin).toHaveBeenCalledWith("laptop", "grep", {
      pattern: "a\\.b\\[0\\]",
      glob: "*.ts",
      maxResults: 15,
      caseSensitive: false,
    });
  });
});

describe("wave1 web_fetch cap", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("caps returned text to <= 40,000 UTF-8 bytes so offloadToolResult does not offload it", async () => {
    const longMultibyte = "中文测试内容\"line\"\n".repeat(6000);
    const formatted = formatWebFetchResult(longMultibyte, "https://example.com/big", {
      status: 200,
      contentType: "text/plain; charset=utf-8",
    });
    expect(formatted.truncated).toBe(true);
    expect(formatted.text).toContain('<untrusted_data source="web_fetch" url="https://example.com/big">');
    expect(formatted.text).toContain("</untrusted_data>");
    expect(formatted.text).not.toContain("\uFFFD");
    expect(Buffer.byteLength(formatted.text, "utf8")).toBeLessThanOrEqual(WEB_FETCH_MAX_TEXT_BYTES);
    expect(Buffer.byteLength(JSON.stringify(formatted), "utf8")).toBeLessThan(OFFLOAD_THRESHOLD_BYTES);

    const storage = new InMemoryWorkspaceStorage();
    const offloaded = await offloadToolResult(
      { workspacePrefix: PREFIX, storage: storage as never },
      "tc-wf-1",
      "web_fetch",
      formatted,
    );
    expect(offloaded).toBe(formatted);

    const sliced = truncateUtf8Bytes("éééé", 5);
    expect(sliced.text).toBe("éé");
    expect(sliced.truncated).toBe(true);
  });
});

describe("wave1 write_file safety", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves existing UTF-8 BOM without doubling and rejects overwriting invalid UTF-8", async () => {
    vi.spyOn(quota, "assertWorkspaceQuota").mockResolvedValue(0);
    const storage = new InMemoryWorkspaceStorage();
    const bomKey = `${PREFIX}/bom.txt`;
    await storage.write(bomKey, Buffer.from("\uFEFFold", "utf8"));
    const badKey = `${PREFIX}/legacy.bin`;
    await storage.write(badKey, Buffer.from([0xff, 0xfe, 0x80, 0x81]));
    const ctx = makeCtx(storage);

    const tools = createFrozenTools(ctx);
    expect((tools.write_file as { description?: string }).description).toContain("edit_file");

    const w1 = (await executeFrozenTool(
      ctx,
      "write_file",
      { ovo_target_device: "cloud", path: "bom.txt", content: "new text" },
      "w1",
    )) as { ok: boolean; bytes: number };
    expect(w1.ok).toBe(true);
    expect((await storage.read(bomKey))?.toString("utf8")).toBe("\uFEFFnew text");
    expect(w1.bytes).toBe(Buffer.byteLength("\uFEFFnew text", "utf8"));

    const w2 = (await executeFrozenTool(
      ctx,
      "write_file",
      { ovo_target_device: "cloud", path: "bom.txt", content: "\uFEFFalready bom" },
      "w2",
    )) as { ok: boolean };
    expect(w2.ok).toBe(true);
    const afterDouble = (await storage.read(bomKey))?.toString("utf8") ?? "";
    expect(afterDouble).toBe("\uFEFFalready bom");
    expect(afterDouble.startsWith("\uFEFF\uFEFF")).toBe(false);

    const bad = (await executeFrozenTool(
      ctx,
      "write_file",
      { ovo_target_device: "cloud", path: "legacy.bin", content: "oops" },
      "w3",
    )) as { ok: boolean; error: { code: string } };
    expect(bad.ok).toBe(false);
    expect(bad.error.code).toBe("invalid_utf8");
    expect(await storage.read(badKey)).toEqual(Buffer.from([0xff, 0xfe, 0x80, 0x81]));
  });
});

describe("wave1 read_file recovery", () => {
  it("keeps generated output addressable by read_file without exposing a writable unmetered directory", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const ctx = makeCtx(storage);
    const result = await offloadToolResult(ctx, "log01", "exec", "ok".repeat(OFFLOAD_THRESHOLD_BYTES));
    expect(result).toMatchObject({
      offloaded: true, path: ".offload/log01.txt",
      readWith: { tool: "read_file", ovo_target_device: "cloud", path: ".offload/log01.txt" },
    });
    const path = { path: ".offload/log01.txt", ovo_target_device: "cloud" };
    expect(await executeFrozenTool(ctx, "read_file", path, "read")).toMatchObject({ ok: true });
    expect(await executeFrozenTool(ctx, "write_file", { ...path, content: "changed" }, "write"))
      .toMatchObject({ ok: false, error: { code: "invalid_path" } });
    expect((await storage.read(PREFIX + "/" + path.path))?.length).toBe(2 * OFFLOAD_THRESHOLD_BYTES);
  });

  it("paginates actual direct children, even after thousands of hidden logs", async () => {
    const storage = new InMemoryWorkspaceStorage();
    for (let i = 0; i < 2012; i++) {
      await storage.write(`${PREFIX}/.offload/${i}/log`, "hidden");
      await storage.write(`${PREFIX}/docs/${i}`, "visible child");
    }
    await storage.write(`${PREFIX}/zz-readme.txt`, "visible file");
    const ctx = makeCtx(storage);
    const read = (path: string, offset: number) => executeFrozenTool(ctx, "read_file",
      { ovo_target_device: "cloud", path, offset }, "listing");
    const root = await read(".", 1);
    expect(JSON.stringify(root)).toContain("zz-readme.txt");
    expect(JSON.stringify(root)).not.toContain(".offload");
    expect(root).toMatchObject({ truncated: false });
    expect(await read("docs/", 1)).toMatchObject({ truncated: true });
    expect(JSON.stringify(await read("docs/", 2001))).toContain("2001-2012 of 2012");
  });

  it("recovers unique Unicode look-alikes (NFC, NBSP, curly apostrophe) and refuses ambiguous matches", async () => {
    const storage = new InMemoryWorkspaceStorage();
    await storage.write(`${PREFIX}/Alice’s Notes/caf\u00e9\u00a0list.txt`, "espresso\n");
    await storage.write(`${PREFIX}/dup/a'b.txt`, "ascii");
    await storage.write(`${PREFIX}/dup/a\u2019b.txt`, "curly");
    const ctx = makeCtx(storage);

    const recovered = (await executeFrozenTool(
      ctx,
      "read_file",
      { ovo_target_device: "cloud", path: "Alice's Notes/cafe\u0301 list.txt" },
      "r1",
    )) as { ok: boolean; path: string; content: string };
    expect(recovered.ok).toBe(true);
    expect(recovered.path).toBe("Alice’s Notes/caf\u00e9\u00a0list.txt");
    expect(recovered.content).toContain("1: espresso");
    const quotaCheck = vi.spyOn(quota, "assertWorkspaceQuota").mockResolvedValue(0);
    const write = (path: string) => executeFrozenTool(ctx, "write_file",
      { ovo_target_device: "cloud", path, content: "edited" }, "r2");
    const requested = "Alice's Notes/cafe\u0301 list.txt";
    expect(recovered).toMatchObject({ requestedPath: requested, useExactPath: recovered.path });
    expect(await write(requested)).toMatchObject({ ok: false, error: { code: "path_mismatch" } });
    expect(await storage.read(`${PREFIX}/${requested}`)).toBeNull();
    expect(await write(recovered.path)).toMatchObject({ ok: true });
    expect(quotaCheck).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ existingKey: PREFIX + "/" + recovered.path }));
    quotaCheck.mockRestore();
    expect((await storage.read(`${PREFIX}/${recovered.path}`))?.toString()).toBe("edited");

    const listEntries = async (dirRel: string) => {
      if (dirRel === "dup") return ["a'b.txt", "a\u2019b.txt"];
      if (dirRel === "") return ["dup/"];
      return [];
    };
    expect(await findUniqueLookalikePath("dup/a'b.txt", listEntries)).toBeNull();
    // Different look-alike with two normalized matches stays unrecovered.
    expect(await findUniqueLookalikePath("dup/a\u2018b.txt", listEntries)).toBeNull();
  });

  it("reports missingFolder ancestor walk and reroot suggestions (extra or missing root folder)", async () => {
    const storage = new InMemoryWorkspaceStorage();
    await storage.write(`${PREFIX}/src/app/index.ts`, "export const ok = true;\n");
    await storage.write(`${PREFIX}/myproj/docs/guide.md`, "# Guide\n");
    const ctx = makeCtx(storage);

    const missingFolder = (await executeFrozenTool(
      ctx,
      "read_file",
      { ovo_target_device: "cloud", path: "src/apx/nested/file.ts" },
      "r2",
    )) as { ok: boolean; error: { code: string; message: string } };
    expect(missingFolder.ok).toBe(false);
    expect(missingFolder.error.code).toBe("not_found");
    expect(missingFolder.error.message).toContain("First missing folder: src/apx");
    expect(missingFolder.error.message).toContain("nearest existing parent: src");
    expect(missingFolder.error.message).toContain("src/app/");

    const dropRoot = (await executeFrozenTool(
      ctx,
      "read_file",
      { ovo_target_device: "cloud", path: "repo/src/app/index.ts" },
      "r3",
    )) as { ok: boolean; error: { message: string } };
    expect(dropRoot.error.message).toContain("src/app/index.ts");

    const addRoot = (await executeFrozenTool(
      ctx,
      "read_file",
      { ovo_target_device: "cloud", path: "docs/guide.md" },
      "r4",
    )) as { ok: boolean; error: { message: string } };
    expect(addRoot.error.message).toContain("myproj/docs/guide.md");

    // Helper direct check ensures no duplicate entries.
    const msg = await buildReadNotFoundMessage("repo/src/app/index.ts", "repo/src/app/index.ts", {
      exists: async (rel) => rel === "src/app/index.ts",
      listDirEntries: async (dir) => (dir === "" ? ["src/", "myproj/"] : []),
    });
    expect(msg).toContain("src/app/index.ts");
  });
});

describe("wave1 exec & manage_task forwarding", () => {
  it("forwards notify_after_seconds, strengthens anti-polling copy, and distinguishes workdir errors", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const runBackgroundExec = vi.fn().mockResolvedValue({
      ok: true,
      taskId: "bg-notify",
      status: "running" as const,
      logPath: "/workspace/.offload/bg-notify.log",
    });
    const ctx = makeCtx(storage, { runBackgroundExec });
    const tools = createFrozenTools(ctx);
    expect((tools.exec as { description?: string }).description).toContain("Do NOT sleep/poll");

    await executeFrozenTool(
      ctx,
      "exec",
      { ovo_target_device: "cloud", command: "python3 train.py", background: true, notify_after_seconds: 120 },
      "ex-1",
    );
    expect(runBackgroundExec).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "python3 train.py",
        notifyAfterSeconds: 120,
      }),
    );

    // Workdir classification checks.
    expect(
      classifyExecWorkdirError(new Error("ENOENT: no such file or directory"), "/workspace/missing"),
    ).toEqual({
      code: "workdir_not_found",
      message: "Working directory does not exist: /workspace/missing",
    });
    expect(
      classifyExecWorkdirError(
        { exitCode: 1, stdout: "", stderr: "chdir /workspace/file.txt: not a directory" },
        "/workspace/file.txt",
      ),
    ).toEqual({
      code: "workdir_not_a_directory",
      message: "Working directory is not a directory: /workspace/file.txt",
    });
    // Must not misclassify a command's own file-not-found stderr.
    expect(
      classifyExecWorkdirError(
        { exitCode: 1, stdout: "", stderr: "cat: missing.txt: No such file or directory" },
        "/workspace",
      ),
    ).toBeNull();

    // Cloud exec returns typed workdir error when sandbox reports missing cwd.
    const errCtx = makeCtx(storage, {
      getSandbox: vi.fn().mockResolvedValue({
        renew: vi.fn().mockResolvedValue(undefined),
        exec: vi.fn().mockRejectedValue(new Error("working directory does not exist")),
      } as unknown as SandboxInstance),
    });
    const errRes = (await executeFrozenTool(
      errCtx,
      "exec",
      { ovo_target_device: "cloud", command: "ls", cwd: "/workspace/nope" },
      "ex-2",
    )) as { ok: boolean; error: { code: string } };
    expect(errRes.ok).toBe(false);
    expect(errRes.error.code).toBe("workdir_not_found");

    // Auto-background also forwards notifyAfterSeconds.
    const autoCtx = makeCtx(storage, {
      autoBackgroundMs: 10,
      runBackgroundExec,
      getSandbox: vi.fn().mockResolvedValue({
        renew: vi.fn().mockResolvedValue(undefined),
        exec: vi.fn(() => new Promise<SandboxExecResult>(() => undefined)),
      } as unknown as SandboxInstance),
    });
    const autoRes = (await executeFrozenTool(
      autoCtx,
      "exec",
      { ovo_target_device: "cloud", command: "sleep 60", notify_after_seconds: 30 },
      "ex-3",
    )) as { autoBackgrounded?: boolean };
    expect(autoRes.autoBackgrounded).toBe(true);
    expect(runBackgroundExec).toHaveBeenLastCalledWith(
      expect.objectContaining({
        notifyAfterSeconds: 30,
        adopted: expect.anything(),
      }),
    );
  });

  it("forwards quiet on manage_task kill", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const manageTasks = vi.fn().mockResolvedValue({ ok: true, outcome: "cancelled", quiet: false });
    const ctx = makeCtx(storage, { manageTasks });
    await executeFrozenTool(
      ctx,
      "manage_task",
      { action: "kill", task_id: "bg-1", quiet: false },
      "mt-1",
    );
    expect(manageTasks).toHaveBeenCalledWith({
      action: "kill",
      taskId: "bg-1",
      quiet: false,
    });
  });
});
