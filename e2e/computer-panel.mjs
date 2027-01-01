// Run with Node after the web build. Uses only a local API and simulated terminal sessions.
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { panelFixture } from "./panel-fixture.mjs";

const browser = await chromium.launch({ channel: "chrome" });
const shots = process.env.OVO_QA_SHOTS;
async function check(width, desktop = false) {
  const fixture = await panelFixture();
  const errors = [], connections = [];
  const page = await browser.newPage({ viewport: { width, height: 856 }, locale: "en-US" });
  page.setDefaultTimeout(4500);
  const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
  const tab = name => page.getByRole("tab", { name, exact: true });
  const text = name => page.getByText(name, { exact: true });
  const shot = async name => {
    if (shots) await page.screenshot({ path: shots + "/" + width + "-" + name + ".png", animations: "disabled" });
  };
  const fits = async () => {
    const overflow = await page.evaluate(() => {
      const view = document.documentElement;
      const selected = document.querySelector('[role="tab"][aria-selected="true"]');
      const strip = selected?.closest('[role="tablist"]')?.getBoundingClientRect();
      const box = selected?.getBoundingClientRect();
      return {
        body: view.scrollWidth > view.clientWidth,
        activeTab: !!(box?.width && strip && (box.left < strip.left - 1 || box.right > strip.right + 1)),
      };
    });
    assert.deepEqual(overflow, { body: false, activeTab: false });
  };
  page.on("pageerror", err => errors.push(err.message));
  page.on("websocket", socket => connections.push(new URL(socket.url()).searchParams.get("session")));
  if (desktop) await page.addInitScript(() => {
    const listeners = new Set();
    const state = window.bridgeState = { visible: false, bounds: null };
    window.ovoDesktop = {
      cobrowserState: async () => ({ ...state }),
      cobrowserSetBounds: async box => { state.bounds = box; return state; },
      cobrowserSetVisible: async visible => {
        state.visible = visible;
        for (const notify of listeners) notify({ ...state });
        return state;
      },
      onCoBrowserStatus: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    };
  });
  try {
    await page.goto(fixture.origin);
    await button("Devices", page.locator(".ovo-chat-header")).click();
    const devices = page.getByRole("dialog");
    await expect(devices).toBeVisible();
    const box = await devices.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width);
    await page.keyboard.press("Escape");
    await expect(devices).toHaveCount(0);
    await button("Overview").click();
    const overview = page.getByRole("dialog", { name: "Overview" });
    await expect(overview.getByText("Check the quarterly totals")).toBeVisible();
    await expect(overview.locator("details")).toHaveCount(3);
    await expect(overview.locator("details[open]")).toHaveCount(0);
    await expect(button("Browser", overview)).toHaveCount(desktop ? 1 : 0);
    await shot("overview");
    await overview.locator("summary").filter({ hasText: "Skills" }).click();
    await expect(overview.getByText("Old skill")).toHaveCount(0);
    await button("Reporting", overview).click();
    await expect(text("Reporting guide")).toBeVisible();
    const dismiss = () => button(width < 1040 ? "Back to chat" : "Hide panel").click();
    await dismiss();
    await button("Terminal").click();
    await expect(text("You control input")).toBeVisible();
    await expect(page.locator(".xterm-helper-textarea:visible")).toBeFocused();
    await page.keyboard.type("one");
    await button("New tab").click();
    await expect(button("Browser",page.getByRole("complementary", { name: "Side panel" }))).toHaveCount(desktop ? 1 : 0);
    await shot("plus");
    await button("New terminal").click();
    await expect(tab("Terminal 2")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".xterm-helper-textarea:visible")).toBeFocused();
    // Returning to an already selected tab should focus its input, even after clicking a toolbar control.
    await button("New tab").click();
    await tab("Terminal 2").click();
    await expect(page.locator(".xterm-helper-textarea:visible")).toBeFocused();
    await page.keyboard.type("two");
    await expect.poll(() => fixture.sessions.size).toBe(2);
    await shot("two");
    if (desktop) {
      await button("New tab").click();
      await button("Browser",page.getByRole("complementary", { name: "Side panel" })).click();
      const state = () => page.evaluate(() => window.bridgeState);
      await expect.poll(async () => (await state()).visible).toBe(true);
      const box = (await state()).bounds;
      assert.ok(box.y >= 40 && box.width > 350 && box.x + box.width <= width);
      await button("New tab").click();
      await expect.poll(async () => (await state()).bounds?.width).toBe(0);
      await button("Background tasks").click();
      await expect.poll(async () => (await state()).visible).toBe(false);
    } else {
      await button("New tab").click();
      await button("Background tasks").click();
    }
    await expect(tab("Background tasks")).toHaveAttribute("aria-selected", "true");
    await text("Run monthly report checks").click();
    await expect(text("Output from check")).toBeVisible();
    page.once("dialog", dialog => dialog.dismiss());
    await button("Stop").click();
    await expect(button("Stop")).toBeVisible();
    page.once("dialog", dialog => dialog.accept());
    await button("Stop").click();
    await expect(text("Stopped")).toBeVisible();
    await tab("Background tasks").click();
    await expect(text("No running tasks")).toBeVisible();
    await shot("tasks");
    await text("Check the workbook").click();
    await expect(text("Found 124 rows.")).toBeVisible();
    await fits();
    await tab("Terminal 1").click();
    await expect(page.locator(".xterm-helper-textarea:visible")).toBeFocused();
    await page.keyboard.type("again");
    const [first, second] = fixture.sessions.keys();
    const input = id => fixture.inputs.filter(row => row[0] === id).map(row => row[1]).join("");
    await expect.poll(() => input(first)).toBe("oneagain");
    assert.equal(input(second), "two");
    assert.deepEqual(connections, ["new", "new"]);
    await button("New tab").click();
    await button("Open files").click();
    const content = page.getByRole("tabpanel");
    await expect(content.getByText(".ovo", { exact: true })).toBeVisible();
    await expect(content.getByText("skills", { exact: true })).toHaveCount(0);
    await content.getByText(".ovo", { exact: true }).click();
    await content.getByText("skills", { exact: true }).click();
    await expect(content.getByText("guide", { exact: true })).toBeVisible();
    await button("~", content).click();
    await text("Readme.md").click();
    await expect(text("Previewing Readme.md")).toBeVisible();
    await button("Close preview").click();
    await fits();
    if (width >= 1040) {
      await button("Maximize panel").click();
      await expect(button("Restore panel")).toBeVisible();
      await button("Restore panel").click();
      await page.setViewportSize({ width: 390, height: 800 });
      await expect(button("Back to chat")).toBeVisible();
      await expect(async () => { await fits(); }).toPass({ timeout: 2000 });
      await page.setViewportSize({ width, height: 856 });
    }
    await dismiss();
    await button("Overview").click();
    await button("All background tasks").click();
    await expect(text("No running tasks")).toBeVisible();
    assert.equal(connections.length, 2);
    await tab("Terminal 2").click();
    await expect(page.locator(".xterm-helper-textarea:visible")).toBeFocused();
    assert.deepEqual(connections, ["new", "new", second]);
    await tab("Terminal 1").click();
    await expect(page.locator(".xterm-helper-textarea:visible")).toBeFocused();
    page.once("dialog", dialog => dialog.accept());
    await button("End session").click();
    await expect(tab("Terminal 1")).toHaveCount(0);
    await expect(tab("Terminal 2")).toHaveAttribute("aria-selected", "true");
    await tab("Terminal 2").click();
    await expect(page.locator(".xterm-helper-textarea:visible")).toBeFocused();
    assert.deepEqual(connections, ["new", "new", second, first]);
    await button("Close Terminal 2").click();
    assert.deepEqual([...fixture.sessions.keys()], [second]);
    await button("New tab").click();
    const resume = page.getByRole("button", { name: /^Reconnect ·/ });
    await expect(resume).toHaveCount(1);
    await resume.click();
    await expect(page.locator(".xterm-helper-textarea:visible")).toBeFocused();
    assert.deepEqual(connections, ["new", "new", second, first, second]);
    await dismiss();
    if (width >= 1040) {
      await button("Subagents").click();
      await page.getByRole("link", { name: "Check the workbook" }).click();
      await expect(text("Found 124 rows.")).toBeVisible();
      await expect(page.locator("[data-ovo-composer]")).toHaveCount(0);
      await expect(text("Parent conversation")).toBeVisible();
    }
    await page.goto(fixture.origin + "/workspace");
    await expect(text("17.4 MiB / 2 GiB")).toBeVisible();
    await expect(button("Terminal")).toHaveCount(0);
    await expect(text("Readme.md")).toBeVisible();
    await expect(page.getByText(/^8 items/)).toBeVisible();
    await shot("files");
    await expect(button("~")).toBeVisible();
    await expect(text("skills")).toHaveCount(0);
    await text(".ovo").last().click({ button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Share folder" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await text(".ovo").last().click();
    await expect(text("settings.json")).toBeVisible();
    await expect(button("New folder")).toHaveCount(0);
    await shot("ovo");
    await text("skills").click();
    await expect(text("guide")).toBeVisible();
    await expect(text(".index.json")).toHaveCount(0);
    await expect(text(".builtin-manifest.json")).toHaveCount(0);
    await text("guide").click();
    await expect(button("Grid view")).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("link", { name: "Manage skills" })).toBeInViewport({ ratio: 1 });
    await text("SKILL.md").click();
    await expect(text("~/.ovo/skills/guide/SKILL.md")).toBeVisible();
    await expect(text("Previewing .ovo/skills/guide/SKILL.md")).toBeVisible();
    await button("Close preview").click();
    await text("templates").click();
    await expect(text("weekly.txt")).toBeVisible();
    await page.getByRole("link", { name: "Manage skills", exact: true }).click();
    await expect(text("Reporting")).toBeVisible();
    await expect(page.getByRole("heading", { name: "My Skills", exact: true })).toBeVisible();
    await shot("skills");
    await button("Edit").first().click();
    const editor = page.getByRole("dialog");
    await expect(editor.getByRole("textbox", { name: "Description", exact: true })).toHaveValue("Write reports");
    await expect(editor.getByRole("textbox", { name: "Instructions (Markdown)", exact: true })).toHaveValue(/Use the latest workbook/);
    await expect(button("Save", editor)).toBeDisabled();
    await editor.getByRole("textbox", { name: "Description", exact: true }).fill("Write weekly reports\nusing the workbook");
    await expect(button("Save", editor)).toBeEnabled();
    await editor.getByRole("textbox", { name: "Description", exact: true }).fill("Write reports");
    await expect(button("Save", editor)).toBeDisabled();
    await button("Cancel", page.getByRole("dialog")).click();
    const confirmations = [];
    for (const name of ["Delete", "Reset all built-ins"]) {
      page.once("dialog", dialog => { confirmations.push(dialog.message()); return dialog.dismiss(); });
      await button(name).click();
    }
    assert.equal(confirmations.length, 2);
    assert.match(confirmations[0], /Reporting/);
    assert.match(confirmations[1], /built-in skills/);
    await expect(text("Reporting")).toBeVisible();
    await button("MCP").click();
    await expect(text("Server MCP")).toBeVisible();
    await button("Skills").click();
    await page.getByRole("link", { name: "Open folder for Reporting" }).click();
    await expect(text("SKILL.md")).toBeVisible();
    const crumbs = page.getByRole("navigation", { name: "Files", exact: true });
    await expect(crumbs.getByRole("button")).toHaveText(["~", ".ovo", "skills", "guide"]);
    await button("Up one level").click();
    await expect(text("guide")).toBeVisible();
    await button("Up one level").click();
    await expect(text("settings.json")).toBeVisible();
    await button("Up one level").click();
    await expect(text("Readme.md")).toBeVisible();
    await expect(text("skills")).toHaveCount(0);
    await expect(page).toHaveURL(fixture.origin + "/workspace");
    await page.reload();
    await expect(text("Readme.md")).toBeVisible();
    await expect(text("skills")).toHaveCount(0);
    await expect(text("17.4 MiB / 2 GiB")).toBeVisible();
    const readings = [];
    const recordUsage = req => { if (req.url().endsWith("/api/computer?usage=1")) readings.push(req.url()); };
    page.on("request", recordUsage);
    await text(".ovo").last().click();
    await text("skills").click();
    await expect.poll(() => readings.length).toBe(1);
    await text("guide").click();
    await expect(text("SKILL.md")).toBeVisible();
    await button("~").click();
    await expect(text("Readme.md")).toBeVisible();
    assert.equal(readings.length, 1);
    page.off("request", recordUsage);
    const search = page.getByRole("searchbox");
    await search.fill("skills");
    await expect(page.getByRole("button", { name: "More actions · Projects" })).toHaveCount(0);
    await expect(text("skills")).toHaveCount(0);
    await search.fill("projects");
    await expect(text("Readme.md")).toHaveCount(0);
    await expect(text("1 item")).toBeVisible();
    await text("Projects").last().click();
    await expect(text("Forecast.md")).toBeVisible();
    await expect(search).toHaveValue("");
    await page.keyboard.press("Alt+ArrowUp");
    await expect(text("Readme.md")).toBeVisible();
    await page.keyboard.press("Alt+ArrowLeft");
    await expect(text("Forecast.md")).toBeVisible();
    await page.keyboard.press("Alt+ArrowRight");
    await expect(text("Readme.md")).toBeVisible();
    await text("Projects").last().click();
    await expect(text("Forecast.md")).toBeVisible();
    await button("Back").click();
    await expect(text("Readme.md")).toBeVisible();
    await button("Forward").click();
    await button("Up one level").click();
    await button("Grid view").click();
    await text("Projects").last().click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Share folder" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await shot("grid");
    await button("List view").click();
    await text(".ovo").last().click();
    await text("settings.json").click();
    await expect(page.getByRole("heading", { name: "~/.ovo/settings.json" })).toBeVisible();
    await page.goBack();
    await expect(text("settings.json")).toBeVisible();
    await expect(text("skills")).toBeVisible();
    await page.goto(fixture.origin + "/workspace");
    await text("Shared with me").click();
    await text("Team designs").click();
    await expect(text("Review.md")).toBeVisible();
    await expect(text("skills")).toBeVisible();
    await expect(button("New folder")).toHaveCount(0);
    await fits();
    await page.goto(fixture.origin + "/automations");
    const prompt = page.locator("textarea").first();
    await prompt.fill("Preserve my draft");
    await button("Run history").click();
    await shot("runs");
    await button("Manage").click();
    await expect(prompt).toHaveValue("Preserve my draft");
    await button("Run history").click();
    await text("Daily review").click();
    await expect(text("Daily totals verified.")).toBeVisible();
    await page.goBack();
    await expect(text("Daily review")).toBeVisible();
    await fits();
    assert.deepEqual(errors, []);
    assert.deepEqual(fixture.unknown, []);
    console.log("Passed", { width, desktop, shellsCreated: connections.filter(id => id === "new").length });
  } catch (error) {
    await shot("error");
    console.error({ width, desktop, errors, unknown: fixture.unknown });
    throw error;
  } finally {
    await page.close();
    await fixture.close();
  }
}
try {
  for (const [width, desktop] of [[1440, false], [390, false], [1200, true]]) await check(width, desktop);
} finally {
  await browser.close();
}
