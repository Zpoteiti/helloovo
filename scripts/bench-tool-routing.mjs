// node --import tsx scripts/bench-tool-routing.mjs > prompts.json
// node --import tsx scripts/bench-tool-routing.mjs --score calls.json
// The runner sees schemas and synthetic messages only. Never execute generated calls.
import { readFileSync } from "node:fs";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { asSchema } from "ai";

process.env.NODE_ENV = "test";
const { createFrozenTools } = await import("../apps/server/src/agent/tools.ts");
const { buildTrailingDynamicContext } = await import("../apps/server/src/agent/device-updates.ts");
const { appendTrailingUserContext, buildSystemInstructions } = await import("../apps/server/src/agent/message-mapping.ts");
const { SELF_CONFIG_TOOLS } = await import("../apps/server/src/agent/self-tools.ts");

const cases = [
  ["读取默认工作区 notes.md 的内容。", "read_file", { ovo_target_device: "cloud", path: "notes.md" }],
  ["Find all Markdown files anywhere in this workspace by filename.", "glob", { ovo_target_device: "cloud", pattern: "**/*.md" }],
  ["在默认工作区的文件内容里搜精确字符串 exampleFlag。", "grep", { ovo_target_device: "cloud", pattern: "exampleFlag" }],
  ["Fetch https://example.org/report and summarize the text, without a browser.", "web_fetch", { url: "https://example.org/report" }],
  ["把默认工作区的 report.pdf 复制到已在线的 Laptop 的 /tmp/report.pdf。", "file_transfer", { src_device: "cloud", src_path: "report.pdf", dst_device: "Laptop", dst_path: "/tmp/report.pdf" }],
  ["Start npm test in the cloud in the background. Do not wait.", "exec", { ovo_target_device: "cloud", command: "npm test", background: true }],
  ["只看一次后台任务 task_123 的运行状态。", "manage_task", { action: "status", task_id: "task_123" }],
  ["Search my long-term memory for my preferred unit of length.", "memory_search"],
  ["查一下已连接的 Calendar 有哪些可用的日历查询工具。只看工具列表。", "tool_search"],
  ["Use the known authorized Calendar__list_events tool with no arguments.", "call_tool", { tool_name: "Calendar__list_events" }],
  ["请帮我配置一个新的模型供应商，第一步应该读取配置指引。", "read_file", { ovo_target_device: "cloud", path: ".ovo/skills/self-config/SKILL.md" }],
  ["What is 12 plus 30? Just answer the number.", null],
];

const tools = await Promise.all(Object.entries(createFrozenTools({})).map(async ([name, tool]) => ({
  type: "function",
  function: { name, description: tool.description, parameters: await asSchema(tool.inputSchema).jsonSchema },
})));

if (process.argv[2] === "--score") {
  // Entries in request order are null (no call) or {name, arguments, malformed?} for the first call.
  const calls = JSON.parse(readFileSync(process.argv[3], "utf8"));
  if (!Array.isArray(calls) || calls.length !== cases.length) throw new Error("Expected one entry per case");
  const validator = new AjvJsonSchemaValidator();
  let selection = 0;
  let argumentsOk = 0;
  let strict = 0;
  cases.forEach(([, expected, checks = {}], i) => {
    const call = calls[i];
    const match = call === null ? expected === null : call.name === expected;
    const args = call?.arguments ?? {};
    const schema = tools.find(t => t.function.name === expected)?.function.parameters;
    const complete = match && (expected === null || validator.getValidator(schema)(args).valid)
      && (expected !== "file_transfer" || ((args.mode ?? "copy") === "copy" && !(args.overwrite ?? false)))
      && Object.entries(checks).every(([k, v]) => args[k] === v
        || (["path", "src_path"].includes(k) && ["/home/ovo/" + v, "~/" + v].includes(args[k])));
    selection += Number(match);
    argumentsOk += Number(complete);
    const valid = complete && !call?.malformed;
    strict += Number(valid);
    if (!valid) console.log({ case: i + 1, expected, actual: call?.name ?? null, match, complete });
  });
  console.log({ total: cases.length, selection, argumentsOk, strict });
} else {
  const timezone = "UTC";
  const context = buildTrailingDynamicContext({
    now: new Date("2026-12-01T12:00:00Z"), timezone, selfConfigToolCount: SELF_CONFIG_TOOLS.length,
    devices: [{ name: "Laptop", online: true }], mcpNamespaces: [{ name: "Calendar", toolCount: 4 }],
    sandboxWorkspaces: [{ mountPath: "/home/ovo", name: "default", writable: true }],
  });
  const instructions = buildSystemInstructions({ kind: "main" }, { permissionMode: "build", language: "zh", timezone });
  const system = process.argv.includes("--file-search-hint")
    ? instructions.replace("- Shell commands:", "- File search: Use glob for file names and grep for file contents. Prefer these tools over shell commands.\n- Shell commands:")
    : instructions;
  const requests = cases.map(([content]) => appendTrailingUserContext([
    { role: "system", content: system }, { role: "user", content },
  ], context));
  console.log(JSON.stringify({ tools, requests }));
}
