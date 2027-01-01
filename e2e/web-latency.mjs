// Run after the Web production build. All traffic stays on loopback.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";

const dist = resolve(import.meta.dirname, "../apps/web/dist");
const types = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".png": "image/png" };
const browser = await chromium.launch({ channel: "chrome" });

async function measure(width, latency) {
  const main = { id: "main", kind: "main" };
  const messages = Array.from({ length: 160 }, (_, i) => ({
    id: String(i), role: i % 2 ? "assistant" : "user",
    content: i % 2 ? `**Answer ${i}** with *Markdown*\n\n- hello\n- world` : `Question ${i}`,
    createdAt: new Date(Date.now() - 100000 + i).toISOString(),
  }));
  const queued = [];
  const sharesLoaded = Promise.withResolvers();
  const shared = { targetType: "user", targetId: "friend", role: "viewer", targetLabel: "Test friend" };
  const usageDay = { date: "2026-12-30", requests: 2, inputTokens: 6, outputTokens: 2, costUsd: 0.25 };
  let cancelling = false;
  let run = 0;
  const calls = [];
  const errors = [];
  const server = createServer(async (req, res) => {
    const { pathname, search } = new URL(req.url, "http://localhost");
    if (!pathname.startsWith("/api/")) {
      if (pathname.includes("ProtectedRoutes")) await delay(latency);
      const path = extname(pathname) ? pathname : "/index.html";
      try {
        const file = await readFile(dist + path);
        res.setHeader("Content-Type", types[extname(path)] ?? "text/html");
        res.end(file);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        res.writeHead(404).end();
      }
      return;
    }
    const key = req.method + " " + pathname.slice(5);
    calls.push(key + search);
    // Consume the upload before the artificial response delay. A navigation
    // can cancel an in-flight request as soon as another view is selected.
    let body = "";
    try {
      for await (const part of req) body += part;
    } catch (error) {
      if (req.destroyed && error.code === "ECONNRESET") return;
      throw error;
    }
    await delay(latency);
    if (res.destroyed) return;
    const routes = {
      "GET me": { user: { id: "tester", name: "Tester" }, hasAnyModel: true, timezone: "Asia/Shanghai" },
      "GET conversations": { main },
      "GET devices": { devices: [] },
      "POST skills/builtin/initialize": { changed: false },
      "GET skills": { skills: [] },
      "GET voice/models": { models: [] },
      "GET conversations/main/messages": { messages, kind: "main", permissionMode: "build" },
      "GET conversations/main/tasks": { tasks: [] },
      "GET conversations/main/pending-messages": { items: queued },
      "GET organizations": { organizations: [] },
      "GET usage": { dailyHeatmap: [usageDay] },
      "GET shares/targets": { users: [], orgs: [], groups: [] },
      "GET shares/workspace/two": { shares: [shared] },
      "GET approvals/saved": { savedApprovals: [] },
      "PATCH me": { user: { id: "tester", name: "Tester" }, timezone: "Asia/Tokyo" },
      "GET computer": { state: "sleeping", idleSeconds: 300, tasks: [], terminals: [] },
      "GET workspaces": { workspaces: [
        { id: "one", name: "One", isDefault: true, ownerUserId: "tester" },
        { id: "two", name: "Two", isDefault: false, ownerUserId: "tester" },
      ] },
      "GET workspaces/one/files": { entries: new URLSearchParams(search).get("path") === "nested"
        ? [{ name: "leaf.txt", path: "nested/leaf.txt", type: "file" }]
        : [{ name: "nested", path: "nested", type: "folder" }] },
      "GET workspaces/two/files": { entries: [{ name: "other.txt", path: "other.txt", type: "file" }] },
    };
    if (key === "GET shares/workspace/two") await sharesLoaded.promise;
    if (key === "PUT shares/workspace/two") {
      const { shares } = JSON.parse(body);
      if (shares.length !== 1 || shares[0].targetId !== shared.targetId || shares[0].role !== "editor") {
        errors.push("unexpected share replacement");
      }
      routes[key] = { ok: true, shares };
    }
    if (key === "POST conversations/main/messages") {
      const row = { role: "user", content: JSON.parse(body).content, createdAt: new Date().toISOString() };
      if (run === 2) {
        queued.push({ ...row, id: "pending", attachments: [], steer: false });
        routes[key] = { runId: "r2", messageId: "pending", queued: true };
      } else {
        const messageId = "sent" + ++run;
        messages.push({ ...row, id: messageId });
        routes[key] = { runId: "r" + run, messageId, queued: false };
      }
    }
    if (key === "PATCH conversations/main/pending-messages/pending") {
      routes[key] = { item: Object.assign(queued[0], JSON.parse(body)) };
    }
    if (key === "DELETE conversations/main/pending-messages/pending") {
      queued.pop();
      routes[key] = { ok: true };
    }
    if (key === "GET runs/r2/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"runId":"r2","seq":1,"type":"text_delta","text":"Working now"}\n\n');
      return;
    }
    if (key === "POST runs/r2/cancel") {
      if (!cancelling) {
        cancelling = true;
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "busy", message: "Try stopping again" } }));
        return;
      }
      routes[key] = { ok: true };
    }
    if (key === "GET runs/r1/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (seq, event) => res.write(`data: ${JSON.stringify({ runId: "r1", seq, ...event })}\n\n`);
      let content = "";
      for (let seq = 1; seq <= 80; seq++) {
        const text = ` part${seq}`;
        content += text;
        send(seq, { type: "text_delta", text });
        await delay(20);
      }
      messages.push({ id: "reply", role: "assistant", content, createdAt: new Date().toISOString() });
      send(81, { type: "done", status: "completed" });
      res.end();
      return;
    }
    if (!routes[key]) errors.push(key);
    res.writeHead(routes[key] ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(routes[key] ?? {}));
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await browser.newPage({ viewport: { width, height: width === 390 ? 820 : 900 }, locale: "en-US", serviceWorkers: "block" });
  page.setDefaultTimeout(6000);
  page.on("pageerror", (err) => errors.push(err.message));
  try {
    await page.addInitScript(() => {
      const sample = window.chatTimings = { longTasks: 0 };
      let sentAt;
      document.addEventListener("keydown", event => {
        if (event.key === "Enter") sentAt ??= performance.now();
      }, true);
      new PerformanceObserver(list => {
        sample.longTasks += list.getEntries().filter(entry => entry.startTime >= sentAt).length;
      }).observe({ type: "longtask" });
      const observer = new MutationObserver(() => {
        const text = document.body?.textContent ?? "";
        if (text.includes("Answer 159")) sample.readyMs ??= Math.round(performance.now());
        if (!sentAt) return;
        const elapsed = Math.round(performance.now() - sentAt);
        if (text.includes("Test prompt")) sample.feedbackMs ??= elapsed;
        if (text.includes("part1")) {
          sample.firstDeltaMs = elapsed;
          observer.disconnect();
        }
      });
      observer.observe(document, { subtree: true, childList: true, characterData: true });
    });
    await page.goto(origin);
    await expect(page.getByText("Answer 159", { exact: true })).toBeAttached();
    const input = page.locator("[data-ovo-composer] textarea");
    await input.fill("Test prompt");
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const scriptTime = async () => (await cdp.send("Performance.getMetrics")).metrics.find(m => m.name === "ScriptDuration").value;
    const before = await scriptTime();
    const settled = page.waitForResponse(r => messages.length === 162 && r.url().endsWith("/tasks"));
    await input.press("Enter");
    await expect(page.getByText(/part1 part2/)).toHaveCount(1);
    await settled;
    await expect(page.getByText(/part79 part80/)).toHaveCount(1);
    await expect(page.getByText("Test prompt", { exact: true })).toHaveCount(1);
    const historyReads = calls.filter(call => call === "GET conversations/main/messages").length;
    const scriptMs = Math.round((await scriptTime() - before) * 1000);
    const timings = await page.evaluate(() => window.chatTimings);
    console.log(JSON.stringify({ width, latency, ...timings, scriptMs, historyReads }));
    assert.ok(timings.readyMs > 0 && timings.feedbackMs <= timings.firstDeltaMs);
    assert.equal(historyReads, 2, "only read history at page load and reconciliation");
    assert.equal(calls.filter(call => call === "GET conversations").length, 2);
    if (width === 1440 && latency === 200) {
      await input.fill("Long turn");
      await input.press("Enter");
      await expect(page.getByText("Working now", { exact: true })).toHaveCount(1);
      await input.fill("Queued prompt");
      await input.press("Enter");
      const button = name => page.getByRole("button", { name, exact: true });
      await button("Edit queued message").click();
      const edit = page.locator('input[value="Queued prompt"]');
      await edit.fill("Queued edit");
      await page.keyboard.press("Enter");
      await expect(page.getByText("Queued edit", { exact: true })).toBeVisible();
      await button("Steer into next step").click();
      await expect(button("Steering")).toHaveCount(1);
      await button("Delete queued message").click();
      await expect(page.getByText("Queued edit", { exact: true })).toHaveCount(0);
      await button("Stop generating").click();
      await expect(page.getByText("Try stopping again")).toBeVisible();
      await button("Stop generating").click();
      await expect(page.getByText("Run cancelled")).toBeVisible();
      assert.equal(calls.filter(c => c === "POST runs/r2/cancel").length, 2);
      assert.equal(calls.filter(c => c === "GET conversations/main/messages").length, 2);
    }
    await page.goto(origin + "/workspace");
    await expect(page.getByRole("heading", { name: "My computer", exact: true })).toBeVisible();
    await page.getByText("nested", { exact: true }).first().click();
    await expect(page.getByText("leaf.txt", { exact: true }).first()).toBeVisible();
    const location = page.getByRole("navigation", { name: "File location" });
    const second = location.getByRole("button", { name: "Two", exact: true });
    await second.click();
    await expect(second).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("other.txt", { exact: true }).first()).toBeVisible();
    assert.deepEqual(calls.filter(call => call.startsWith("GET workspaces/two/")), ["GET workspaces/two/files?compact=1"]);
    if (width === 1440 && latency === 200) {
      await page.getByRole("button", { name: "Share drive" }).click();
      const dialog = page.getByRole("dialog");
      const save = dialog.getByRole("button", { name: "Save" });
      await expect(save).toBeDisabled();
      sharesLoaded.resolve();
      await expect(dialog.getByText("Test friend")).toBeVisible();
      await dialog.locator("select").last().selectOption("editor");
      await save.click();
      await expect(dialog).toHaveCount(0);
      assert.equal(calls.filter(c => c === "GET shares/workspace/two").length, 1);
      assert.equal(calls.filter(c => c === "PUT shares/workspace/two").length, 1);

      await page.goto(origin + "/usage");
      await page.getByRole("button", { name: "Week", exact: true }).click();
      await expect(page.getByText("2026-12-28", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Month", exact: true }).click();
      await expect(page.getByText("2026-12", { exact: true })).toBeVisible();
      assert.equal(calls.filter(c => c.startsWith("GET usage?")).length, 1);

      await page.goto(origin + "/settings?tab=preferences");
      const tz = page.locator("select:visible").first();
      await expect(tz).toHaveValue("Asia/Shanghai");
      const beforeSave = calls.filter(c => c === "GET me").length;
      await tz.selectOption("Asia/Tokyo");
      await expect(tz).toBeEnabled();
      await expect(tz).toHaveValue("Asia/Tokyo");
      assert.equal(calls.filter(c => c === "PATCH me").length, 1);
      assert.equal(calls.filter(c => c === "GET me").length, beforeSave);
    }
    assert.deepEqual(errors, []);
  } finally {
    sharesLoaded.resolve();
    await page.close();
    server.closeAllConnections();
    server.close();
  }
}

try {
  for (const width of [1440, 390]) for (const latency of [0, 200]) await measure(width, latency);
} finally {
  await browser.close();
}
