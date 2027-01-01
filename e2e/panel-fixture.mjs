// Local, deterministic API and PTY peers for the production web build.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve } from "node:path";
import { WebSocketServer } from "ws";

const dist = resolve(import.meta.dirname, "../apps/web/dist");
const types = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png" };
const ago = mins => new Date(Date.now() - mins * 60_000).toISOString();
const main = { id: "main", kind: "main" };
const thread = { id: "sub", title: "Check the workbook", kind: "subagent", parentConversationId: "main",
  taskId: "delegate", status: "completed", updatedAt: ago(12) };
const todos = [
  { content: "Read the source data", status: "completed", priority: "medium" },
  { content: "Check the quarterly totals", status: "in_progress", priority: "high" },
];
const docs = ["Projects", "Receipts", ".ovo", "Quarterly report.xlsx", "Readme.md", "Design review.pdf", "Team notes.txt", "年度工作计划.docx"];
const listing = (items, path = "") => ({ entries: items.map((name, i) => ({
  name, path: path + name, updatedAt: ago(3 + i * 200), type: name !== ".ovo" && name.includes(".") ? "file" : "folder",
  ...(name !== ".ovo" && name.includes(".") && { size: 2302 * (i + 1), etag: "file-" + i, contentType: "text/plain" }),
})) });

export async function panelFixture() {
  const tasks = [
    { id: "check", label: "Run monthly report checks", status: "running", startedAt: ago(1), finishedAt: null },
    { id: "test", label: "Validate the spreadsheet", status: "completed", startedAt: ago(18), finishedAt: ago(14) },
    { id: "long", label: "Extract tables from the archived quarterly reports in the company shared folder", status: "failed", startedAt: ago(46), finishedAt: ago(44) },
  ].map(item => ({ ...item, kind: "exec", conversationId: "main", targetDevice: "cloud" }));
  const sessions = new Map(), inputs = [], unknown = [];
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    if (pathname === "/health") return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
    if (!pathname.startsWith("/api/")) {
      const file = extname(pathname) ? resolve(dist, "." + pathname) : dist + "/index.html";
      if (!file.startsWith(dist + "/")) return res.writeHead(403).end();
      try {
        const data = await readFile(file);
        res.writeHead(200, { "Content-Type": types[extname(file)] ?? "text/html" }).end(data);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        res.writeHead(404).end();
      }
      return;
    }
    const route = pathname.slice(5);
    const directory = searchParams.get("path");
    const folders = new Map([
      [".ovo", ["skills"]], [".ovo/skills", ["guide", ".index.json", ".builtin-manifest.json"]],
      [".ovo/skills/guide", ["SKILL.md", "templates"]], [".ovo/skills/guide/templates", ["weekly.txt"]],
    ]);
    const entries = directory ? listing(folders.get(directory) ?? ["Forecast.md", "Results.csv", "Drafts"], directory + "/") : listing(docs);
    const user = { id: "qa", name: "Test User" };
    const all = {
      me: { user, hasAnyModel: true, timezone: "Etc/UTC" },
      conversations: { main, subagents: [thread], sideQuests: [], channelMirrors: [] },
      "conversations/main/messages": { kind: main.kind, messages: [
        { id: "q1", role: "user", content: "Can you check the figures in my latest workbook?", createdAt: ago(2) },
        { id: "a1", role: "assistant", content: "I’ve opened the workbook and started checking the quarterly totals.", createdAt: ago(1),
          toolCalls: [{ toolCallId: "t1", toolName: "todowrite", todos, ok: true, args: { todos } }] },
      ] },
      "conversations/sub/messages": { kind: "subagent", messages: [{ id: "m2", role: "assistant", content: "Found 124 rows.", createdAt: ago(12) }] },
      "conversations/daily/messages": { kind: "automation", messages: [{ id: "m3", role: "assistant", content: "Daily totals verified.", createdAt: ago(37) }] },
      // The desktop shell can discover the empty device list without pairing a real machine.
      "devices/pairing-codes": { code: null },
      devices: { devices: [] }, organizations: { organizations: [] }, "voice/models": { models: [] },
      "approvals/saved": { savedApprovals: [] },
      "me/settings": { language: "en", managedOrganizations: [], providers: [] },
      "mcp/servers": { servers: [] },
      "skills/builtin/initialize": { changed: false },
      skills: { skills: [{ id: "guide", name: "Reporting", description: "Write reports", enabled: true, source: "user", supportingFileCount: 1 },
        { id: "archived", name: "Old skill", enabled: false }] },
      "skills/guide": { id: "guide", name: "Reporting", description: "Write reports", etag: "fixture-version-1", path: ".ovo/skills/guide/SKILL.md", body: "# Reporting guide\n\nUse the latest workbook." },
      computer: { state: "warm", idleSeconds: 300, terminals: [...sessions.values()], tasks,
        storage: { usedBytes: 18271234, limitBytes: 2 * 1024 ** 3, environmentPersistent: true, savedAt: ago(3) } },
      automations: { crons: [], webhooks: [], runs: [{ id: "daily-run", conversationId: "daily", title: "Daily review",
        status: "completed", triggerSource: "cron", createdAt: ago(38), updatedAt: ago(37) }] },
      workspaces: { workspaces: [{ id: "home", name: "Home", isDefault: true, ownerUserId: user.id },
        { id: "shared1", name: "Team designs", ownerUserId: "another", ownerName: "Reviewer", folder: {}, role: "viewer", readOnly: true }] },
      "workspaces/home/files": entries,
      "workspaces/shared1/files": listing(["Review.md", "skills"]),
      "shares/targets": { users: [], orgs: [], groups: [] },
    };
    if (route.endsWith("/files/content")) return res.writeHead(200, { "Content-Type": "text/plain" }).end("Previewing " + searchParams.get("path"));
    if (route.endsWith("/pending-messages")) all[route] = { items: [] };
    if (route.endsWith("/tasks")) all[route] = { tasks: [] };
    for (const task of tasks) {
      if (route === "tasks/" + task.id + "/kill" && req.method === "POST") {
        task.status = "cancelled";
        all[route] = { ok: true, status: task.status };
      }
      if (route === "computer/commands/" + task.id) all[route] = { status: task.status,
        output: "Output from " + task.id, error: task.status === "failed" ? "Missing input" : null };
    }
    if (!all[route]) unknown.push(route);
    res.writeHead(all[route] ? 200 : 404, { "Content-Type": "application/json" }).end(JSON.stringify(all[route] ?? {}));
  });
  const ws = new WebSocketServer({ server, path: "/ws/computer/terminal" });
  ws.on("connection", (socket, request) => {
    const params = new URL(request.url, "http://localhost").searchParams;
    const id = params.get("session") === "new" ? randomUUID() : params.get("session");
    if (!sessions.has(id)) sessions.set(id, { id, controller: "user", createdAt: Date.now(), expiresAt: Date.now()+300000 });
    socket.send(JSON.stringify({ type: "ready", id, controller: "user" }));
    let offset = 0;
    const send = text => {
      const data = Buffer.from(text);
      const header = Buffer.alloc(8);
      header.writeBigUInt64BE(BigInt(offset));
      offset += data.length;
      socket.send(Buffer.concat([header, data]));
    };
    send("ovo@cloud:~$ ");
    socket.on("message", data => {
      const message = JSON.parse(data.toString());
      if (message.type === "input") { inputs.push([id, message.data]); send(message.data); }
      if (message.type === "close") { sessions.delete(id); socket.send(JSON.stringify({ type: "exit" })); socket.close(); }
    });
  });
  await new Promise(ready => server.listen(0, "127.0.0.1", ready));
  return {
    origin: "http://127.0.0.1:" + server.address().port, sessions, inputs, unknown,
    async close() {
      for (const socket of ws.clients) socket.terminate();
      ws.close();
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    },
  };
}
