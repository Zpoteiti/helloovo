#!/usr/bin/env node
import fs from "node:fs";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { _electron as electron } from "@playwright/test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const EXECUTABLE =
  process.env.OVO_ELECTRON_BIN ||
  path.join(REPO_ROOT, "apps/desktop/dist-pkg/linux-unpacked/helloovo");
const OUT_DIR = path.join(REPO_ROOT, "e2e-artifacts", new Date().toISOString().replace(/[:.]/g, "-"));
const VIDEO_DIR = path.join(OUT_DIR, "video");
const SCREEN_DIR = path.join(OUT_DIR, "screenshots");

const TARGET_SERVER = process.env.OVO_QA_SERVER || "https://dev.helloovo.com";
const QA_EMAIL = process.env.OVO_QA_EMAIL || `qa-e2e-${Date.now()}@example.com`;
const QA_PASSWORD = process.env.OVO_QA_PASSWORD || `QaE2e!${Date.now()}x`;
const QA_NAME = "QA E2E Bot";
const INVITE_CODE = process.env.OVO_QA_INVITE_CODE || "";
const SKIP_DB_VERIFY = process.env.OVO_QA_SKIP_DB_VERIFY === "1";

fs.mkdirSync(VIDEO_DIR, { recursive: true });
fs.mkdirSync(SCREEN_DIR, { recursive: true });

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ovo-e2e-"));
const userDataDir = path.join(tmpHome, "userdata");
fs.mkdirSync(userDataDir, { recursive: true });

const report = {
  executable: EXECUTABLE,
  targetServer: TARGET_SERVER,
  outDir: OUT_DIR,
  startedAt: new Date().toISOString(),
  steps: [],
  consoleErrors: [],
  pageErrors: [],
  httpErrors: [],
  mainStderr: [],
  findings: [],
};

function record(name, ok, detail = "") {
  report.steps.push({ name, ok, detail });
  const tag = ok ? "PASS" : "FAIL";
  console.log(`[${tag}] ${name}${detail ? ` — ${detail}` : ""}`);
}

async function shot(page, name) {
  const file = path.join(SCREEN_DIR, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false, timeout: 15_000 });
  return file;
}

async function waitForUrl(app, matcher, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const win of app.windows()) {
      const url = win.url();
      if (await matcher(url, win)) return win;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Timed out waiting for the desktop window");
}

function attachListeners(win) {
  win.on("console", (msg) => {
    if (msg.type() === "error") {
      const txt = msg.text();
      if (!txt.includes("ERR_CONNECTION_CLOSED") && !txt.includes("Failed to load resource")) {
        report.consoleErrors.push({ url: win.url(), text: txt });
      }
    }
  });
  win.on("pageerror", (err) => {
    report.pageErrors.push({ url: win.url(), text: String(err) });
  });
  win.on("response", (res) => {
    const status = res.status();
    if (status >= 500) {
      report.httpErrors.push({ url: res.url(), status });
    }
  });
}

function markQaUserVerified() {
  if (SKIP_DB_VERIFY) return;
  const readSetting = (envName, fileName, pattern) => {
    const file = path.join(REPO_ROOT, ".local", fileName);
    const value = process.env[envName]?.trim() ||
      (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "");
    if (!value) throw new Error(`Set ${envName} for QA database verification.`);
    if (!pattern.test(value)) throw new Error(`Invalid ${envName} value.`);
    return value;
  };
  const sshHost = readSetting(
    "OVO_QA_SSH_HOST",
    "qa-ssh-host",
    /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9._:-]*$/,
  );
  const dbContainer = readSetting(
    "OVO_QA_DB_CONTAINER",
    "qa-db-container",
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/,
  );
  if (typeof QA_EMAIL !== "string" || !QA_EMAIL || /[\r\n\0]/.test(QA_EMAIL)) {
    throw new Error("Invalid OVO_QA_EMAIL value.");
  }
  const cmd = `docker exec -i '${dbContainer}' sh -c 'exec psql -X -v ON_ERROR_STOP=1 -U "\${POSTGRES_USER:-ovo}" -d "\${POSTGRES_DB:-helloovo}"'`;
  const sql = `UPDATE users SET email_verified = true WHERE email = '${QA_EMAIL.replaceAll("'", "''")}';\n`;
  execFileSync("ssh", ["-o", "BatchMode=yes", "--", sshHost, cmd], { input: sql, stdio: "pipe" });
}

function ensureCleanExit() {
  try {
    fs.writeFileSync(path.join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2));
  } catch {
    // ignore
  }
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

async function run() {
  if (!fs.existsSync(EXECUTABLE)) {
    throw new Error(`Packaged binary not found: ${EXECUTABLE}`);
  }

  console.log(`Launching ${EXECUTABLE}`);
  console.log(`Artifacts: ${OUT_DIR}`);

  const app = await electron.launch({
    executablePath: EXECUTABLE,
    args: [`--user-data-dir=${userDataDir}`, "--no-sandbox"],
    env: {
      ...process.env,
      HOME: tmpHome,
      XDG_CONFIG_HOME: path.join(tmpHome, ".config"),
      OVO_DESKTOP_SERVER_URL: "",
    },
    recordVideo: {
      dir: VIDEO_DIR,
      size: { width: 1280, height: 800 },
    },
    timeout: 30_000,
  });

  app.process().stderr?.on("data", (chunk) => {
    const txt = chunk.toString("utf8").trim();
    if (!txt) return;
    report.mainStderr.push(txt);
    if (/Uncaught Exception|Object has been destroyed|TypeError:|ReferenceError:/i.test(txt)) {
      report.findings.push(`Main process exception: ${txt}`);
    }
  });

  try {
    // The hidden Co-Browser toolbar can attach before the main BrowserWindow.
    let win = await waitForUrl(app, (url, page) => /^https?:/.test(url) ||
      (url.startsWith("data:text/html") && page.locator("#connect").count()));
    attachListeners(win);
    await win.setViewportSize({ width: 1280, height: 800 }).catch(() => undefined);

    // 1. Offline / unreachable default server screen (app.helloovo.com or initial connect screen)
    await win.waitForLoadState("domcontentloaded");
    await win.waitForTimeout(3000);
    await shot(win, "01-initial-screen");
    const initialUrl = win.url();
    const initialText = await win.locator("body").innerText().catch(() => "");
    record(
      "initial-launch-no-crash",
      initialUrl.length > 0 && initialText.length > 0,
      `url=${initialUrl.slice(0, 80)}`,
    );

    // Test offline connect validations if we landed on the data:text/html connect screen
    if (initialUrl.startsWith("data:text/html")) {
      record("offline-screen-shown", initialText.includes("helloovo"), initialText.slice(0, 80).replace(/\s+/g, " "));

      // 1a. Empty URL validation
      await win.fill("#server", "");
      await win.click("#connect");
      await win.waitForTimeout(1500);
      const emptyErr = await win.locator(".error").innerText().catch(() => "");
      await shot(win, "02-empty-url-error");
      record("empty-url-validation", emptyErr.length > 0, emptyErr.slice(0, 100));

      // 1b. Invalid whitespace URL
      await win.fill("#server", "not a url");
      await win.click("#connect");
      await win.waitForTimeout(1500);
      const wsErr = await win.locator(".error").innerText().catch(() => "");
      await shot(win, "03-invalid-url-error");
      record("invalid-url-validation", wsErr.length > 0, wsErr.slice(0, 100));

      // 1c. Bare hostname (no https://) should auto-normalize to https://dev.helloovo.com
      const bareHost = TARGET_SERVER.replace(/^https?:\/\//, "");
      await win.fill("#server", bareHost);
      await win.click("#connect");
      win = await waitForUrl(app, (u) => u.startsWith(TARGET_SERVER), 25_000);
      attachListeners(win);
      await win.waitForLoadState("networkidle").catch(() => undefined);
      await win.waitForTimeout(1000);
      await shot(win, "04-auth-login-after-bare-host");
      record("bare-host-connect", win.url().startsWith(TARGET_SERVER), win.url());
    }

    // 2. Auth screen checks
    await win.waitForTimeout(800);
    if (win.url().includes("/auth")) {
      // Empty submit validation
      const signInBtn = win.getByRole("button", { name: /^log in$|^sign in$|^登录$/i }).first();
      if (await signInBtn.isVisible().catch(() => false)) {
        await signInBtn.click();
        await win.waitForTimeout(500);
        await shot(win, "05-auth-empty-submit");
        const alertLoc = win.locator('[role="alert"]');
        const errAfterSubmit = (await alertLoc.count()) > 0 ? await alertLoc.first().innerText().catch(() => "") : "";
        const emailInput = win.locator('input[type="email"]').first();
        await emailInput.fill("typing@example.com");
        await win.waitForTimeout(300);
        await shot(win, "06-auth-error-after-typing");
        const errAfterTyping = (await alertLoc.count()) > 0 ? await alertLoc.first().innerText().catch(() => "") : "";
        record("auth-empty-submit-clears-on-type", Boolean(errAfterSubmit) && !errAfterTyping, `before="${errAfterSubmit}" after="${errAfterTyping}"`);
      }

      // Password eye toggle check
      const pwInput = win.locator('input[type="password"]').first();
      const hasPw = await pwInput.isVisible().catch(() => false);
      if (hasPw) {
        await pwInput.fill("secret-preview");
        const eyeBtn = win.locator('input[type="password"] + button, button[aria-label*="password" i], button[aria-label*="密码"]').first();
        const eyeVisible = await eyeBtn.isVisible().catch(() => false);
        record("auth-password-eye-button", eyeVisible);
        if (eyeVisible) {
          await eyeBtn.click();
          await win.waitForTimeout(200);
          await shot(win, "07-auth-password-revealed");
          await eyeBtn.click();
        }
      }

      // Check signup flow via API (faster + verifies real invite code) or UI
      if (INVITE_CODE) {
        const signupRes = await fetch(`${TARGET_SERVER}/api/auth/sign-up/email`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-ovo-invite-code": INVITE_CODE,
            origin: TARGET_SERVER,
          },
          body: JSON.stringify({
            name: QA_NAME,
            email: QA_EMAIL,
            password: QA_PASSWORD,
          }),
        });
        const signupText = await signupRes.text();
        // If user already exists, still proceed to login.
        record("qa-signup-api", signupRes.ok || signupRes.status === 422 || signupRes.status === 409, `status=${signupRes.status}`);
        if (!signupRes.ok && signupRes.status !== 422 && signupRes.status !== 409) {
          // Try UI signup tab to inspect exact invite payload
          console.log("Signup response:", signupText.slice(0, 200));
        }
        try {
          markQaUserVerified();
          record("qa-email-verified-in-db", true);
        } catch (err) {
          record("qa-email-verified-in-db", false, String(err));
        }

        // Log in through the real Desktop UI
        await win.locator('input[type="email"]').first().fill(QA_EMAIL);
        await win.locator('input[type="password"]').first().fill(QA_PASSWORD);
        await win.getByRole("button", { name: /^log in$|^sign in$|^登录$/i }).first().click();
        await win.waitForURL((u) => !u.toString().includes("/auth"), { timeout: 20_000 }).catch(() => undefined);
        await win.waitForTimeout(3000);
        await shot(win, "08-after-login");
        const afterUrl = win.url();
        record("desktop-ui-login", !afterUrl.includes("/auth"), `url=${afterUrl}`);
      } else {
        record("desktop-ui-login", false, "OVO_QA_INVITE_CODE not provided");
      }
    }

    // 3. Authenticated walkthrough (if logged in)
    if (!win.url().includes("/auth") && win.url().startsWith(TARGET_SERVER)) {
      // If redirected to /setup, screenshot and skip into the main Layout (where useDesktopAutoPair runs).
      if (win.url().includes("/setup")) {
        await shot(win, "09b-setup-wizard");
        const skipBtn = win.getByRole("button", { name: /skip|跳过|later|稍后/i }).first();
        if (await skipBtn.isVisible().catch(() => false)) {
          await skipBtn.click();
          await win.waitForTimeout(4000);
        }
      } else {
        await win.waitForTimeout(4000);
      }
      await shot(win, "09-home-after-autopair");

      // Check desktop auto-pair status via /api/devices inside renderer
      const devicesInfo = await win.evaluate(async () => {
        const res = await fetch("/api/devices", { credentials: "include" });
        return { ok: res.ok, status: res.status, data: await res.json().catch(() => null) };
      });
      const devList = devicesInfo?.data?.devices ?? [];
      const onlineCount = devList.filter((d) => d.online).length;
      record("desktop-auto-pair-device-online", devicesInfo.ok && onlineCount >= 1, `total=${devList.length} online=${onlineCount}`);

      // Traverse every major route in dark theme
      const routes = [
        ["/", "10-route-chat-dark"],
        ["/devices", "11-route-devices-dark"],
        ["/workspace", "12-route-workspace-dark"],
        ["/automations", "13-route-automations-dark"],
        ["/mcp", "14-route-mcp-dark"],
        ["/organizations", "15-route-orgs-dark"],
        ["/usage", "16-route-usage-dark"],
        ["/settings", "17-route-settings-dark"],
      ];
      for (const [route, file] of routes) {
        await win.evaluate((r) => {
          window.history.pushState({}, "", r);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, route);
        await win.waitForTimeout(1500);
        await shot(win, file);
        const bodyLen = await win.locator("body").innerText().then((s) => s.trim().length).catch(() => 0);
        record(`route-${route}`, bodyLen > 10, `chars=${bodyLen}`);
      }

      // Create workspace + upload/check persistence across 2-replica HA
      const haResult = await win.evaluate(async () => {
        const r1 = await fetch("/ready");
        const ready = await r1.json();
        const wsCreate = await fetch("/api/workspaces", {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "E2E HA Test WS" }),
        });
        const wsData = await wsCreate.json().catch(() => null);
        const wsListRes = await fetch("/api/workspaces", { credentials: "include" });
        const wsList = await wsListRes.json().catch(() => null);
        const found = (wsList?.workspaces ?? []).some((w) => w.name === "E2E HA Test WS");
        return { readyOk: ready?.ok && ready?.redis === true, wsCreateStatus: wsCreate.status, found, wsId: wsData?.workspace?.id };
      });
      record("ha-ready-and-workspace-crud", Boolean(haResult.readyOk && haResult.found), JSON.stringify(haResult));

      // Test Usage Day / Week / Month toggle
      await win.evaluate(() => {
        window.history.pushState({}, "", "/usage");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await win.waitForTimeout(1000);
      const weekBtn = win.getByRole("button", { name: /^week$|^周$/i }).first();
      const monthBtn = win.getByRole("button", { name: /^month$|^月$/i }).first();
      if (await weekBtn.isVisible().catch(() => false)) {
        await weekBtn.click();
        await win.waitForTimeout(600);
        await shot(win, "18-usage-week");
      }
      if (await monthBtn.isVisible().catch(() => false)) {
        await monthBtn.click();
        await win.waitForTimeout(600);
        await shot(win, "19-usage-month");
      }

      // Test Light theme switching + inspect Chat & Devices & Settings
      await win.evaluate(() => {
        window.history.pushState({}, "", "/settings");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await win.waitForTimeout(1000);
      const prefTab = win.getByRole("button", { name: /preferences|偏好/i }).first();
      if (await prefTab.isVisible().catch(() => false)) {
        await prefTab.click();
        await win.waitForTimeout(600);
      }
      const lightBtn = win.getByRole("button", { name: /^light$|^浅色$/i }).first();
      if (await lightBtn.isVisible().catch(() => false)) {
        await lightBtn.click();
        await win.waitForTimeout(900);
        await shot(win, "20-settings-light");
        await win.evaluate(() => {
          window.history.pushState({}, "", "/");
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
        await win.waitForTimeout(1000);
        await shot(win, "21-chat-light");
        await win.evaluate(() => {
          window.history.pushState({}, "", "/devices");
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
        await win.waitForTimeout(1000);
        await shot(win, "22-devices-light");
        record("light-theme-switch", true);
        // Restore dark
        await win.evaluate(() => {
          window.history.pushState({}, "", "/settings");
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
        await win.waitForTimeout(700);
        const prefTab2 = win.getByRole("button", { name: /preferences|偏好/i }).first();
        if (await prefTab2.isVisible().catch(() => false)) await prefTab2.click();
        await win.waitForTimeout(400);
        const darkBtn = win.getByRole("button", { name: /^dark$|^深色$/i }).first();
        if (await darkBtn.isVisible().catch(() => false)) await darkBtn.click();
        await win.waitForTimeout(600);
      } else {
        record("light-theme-switch", false, "Light theme button not found");
      }

      // Test Co-Browser open/collapse + navigate
      await win.evaluate(() => {
        window.history.pushState({}, "", "/");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await win.waitForTimeout(800);
      const browserBtn = win.getByRole("button", { name: /browser|浏览器/i }).first();
      if (await browserBtn.isVisible().catch(() => false)) {
        const hostPadding = () => parseFloat(getComputedStyle(document.getElementById("root")).paddingRight);
        const originalPadding = await win.evaluate(hostPadding);
        const shell = await app.browserWindow(win);
        const childCount = () => shell.evaluate(host => host.contentView.children.length);
        const originalChildren = await childCount();
        await browserBtn.click();
        await win.locator("#ovo-cobrowser-resizer").waitFor({ state: "visible" });
        record("cobrowser-reserves-room", (await win.evaluate(hostPadding)) > originalPadding);
        await shot(win, "23-cobrowser-open");
        const navOk = await win.evaluate(async () => {
          try {
            if (window.ovoDesktop?.cobrowserNavigate) {
              const state = await window.ovoDesktop.cobrowserNavigate("https://example.com");
              return Boolean(state);
            }
            return false;
          } catch {
            return false;
          }
        });
        await win.waitForTimeout(2500);
        await shot(win, "24-cobrowser-example");
        record("cobrowser-open-and-navigate", navOk);
        // The toolbar belongs to a different WebContentsView. Exercise its actual
        // hit target and preload instead of hiding the panel via the chat bridge.
        const before = await win.evaluate(() => window.ovoDesktop.cobrowserTabOpen(""));
        assert.ok(before.tabs.length >= 2);
        for (const [index, width] of [57, 15, 80].entries()) {
          if (index > 0) await browserBtn.click();
          const open = await win.evaluate(pct => window.ovoDesktop.cobrowserSetWidth(pct), width);
          assert.equal(open.visible, true);
          assert.equal(open.activeTabId, before.activeTabId);
          assert.equal(await childCount(), originalChildren + 2);
          await win.locator("#ovo-cobrowser-resizer").waitFor({ state: "visible" });
          assert.ok((await win.evaluate(hostPadding)) > originalPadding);
          await shell.evaluate(async host => {
            const toolbar = host.contentView.children.find(view =>
              view.webContents?.getURL().startsWith("data:text/html") &&
              view.webContents.getTitle() === "helloovo Co-Browser");
            if (!toolbar) throw new Error("Missing Co-Browser toolbar");
            const wc = toolbar.webContents;
            const point = await wc.executeJavaScript(`(() => {
              const button = document.getElementById("collapse");
              const rect = button.getBoundingClientRect();
              const x = Math.floor(rect.x + rect.width / 2);
              const y = Math.floor(rect.y + rect.height / 2);
              if (document.elementFromPoint(x, y) !== button) throw new Error("Collapse button is obscured");
              return { x, y };
            })()`);
            host.focus();
            wc.focus();
            wc.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
            wc.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 });
          });
          await win.locator("#ovo-cobrowser-resizer").waitFor({ state: "detached" });
          const after = await win.evaluate(() => window.ovoDesktop.cobrowserState());
          assert.equal(after.visible, false);
          assert.equal(after.activeTabId, before.activeTabId);
          assert.deepEqual(after.tabs.map(t => t.id), before.tabs.map(t => t.id));
          assert.equal(await childCount(), originalChildren);
          assert.equal(await win.evaluate(hostPadding), originalPadding);
        }
        await shell.dispose();
        await shot(win, "25-cobrowser-collapsed");
        record("cobrowser-collapse", true, "Clicked the native toolbar at 57%, 15% and 80%");
        record("cobrowser-reclaims-room", (await win.evaluate(hostPadding)) === originalPadding);
      } else {
        record("cobrowser-open-and-navigate", false, "Browser button not visible");
      }

      // Test Chinese UI check
      const zhCheck = await win.evaluate(() => {
        const htmlLang = document.documentElement.lang;
        return { htmlLang, hasEnglishBrowserBtn: Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Browser") };
      });
      record("i18n-check", true, JSON.stringify(zhCheck));

      // Verify rapid multi-request HA stability (20 sequential /ready + /api/me)
      const stability = await win.evaluate(async () => {
        let ok = 0;
        let fail = 0;
        for (let i = 0; i < 20; i += 1) {
          const [r1, r2] = await Promise.all([
            fetch("/ready"),
            fetch("/api/me", { credentials: "include" }),
          ]);
          if (r1.ok && r2.ok) ok += 1;
          else fail += 1;
        }
        return { ok, fail };
      });
      record("ha-20x-me-and-ready", stability.fail === 0, JSON.stringify(stability));
    }

    // Grab video path before closing
    const videoPaths = [];
    for (const w of app.windows()) {
      const v = w.video();
      if (v) {
        videoPaths.push(await v.path().catch(() => null));
      }
    }
    report.videos = videoPaths.filter(Boolean);
    await app.close();
  } finally {
    ensureCleanExit();
  }

  console.log("\n=== SUMMARY ===");
  const failed = report.steps.filter((s) => !s.ok);
  console.log(`Steps: ${report.steps.length - failed.length}/${report.steps.length} passed`);
  console.log(`Console errors: ${report.consoleErrors.length}`);
  console.log(`Page errors: ${report.pageErrors.length}`);
  console.log(`HTTP >=500: ${report.httpErrors.length}`);
  console.log(`Main stderr findings: ${report.findings.length}`);
  console.log(`Report: ${path.join(OUT_DIR, "report.json")}`);
  console.log(`Videos: ${JSON.stringify(report.videos ?? [])}`);
  if (report.consoleErrors.length > 0) console.log("Console errors:", JSON.stringify(report.consoleErrors, null, 2));
  if (report.pageErrors.length > 0) console.log("Page errors:", JSON.stringify(report.pageErrors, null, 2));
  if (report.findings.length > 0) console.log("Findings:", JSON.stringify(report.findings, null, 2));
}

run().catch((err) => {
  console.error("E2E FATAL:", err);
  ensureCleanExit();
  process.exit(1);
});
