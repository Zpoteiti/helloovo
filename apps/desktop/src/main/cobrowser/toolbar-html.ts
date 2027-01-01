/**
 * Co-Browser toolbar HTML (PURE string builder, strict CSP, no remote assets).
 * Hosted in a small WebContentsView above the page view; talks to main only
 * through the sandboxed preload `window.ovoDesktop` whitelist.
 */

import { DIALOG_CSP } from "../security.js";

export function buildCobrowserToolbarHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${DIALOG_CSP}" />
<title>helloovo Co-Browser</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #0e1113; color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  #bar { height: 100%; display: flex; flex-direction: column; gap: 4px; padding: 5px 7px; border-bottom: 1px solid #263137; background: #10161a; }
  .row { display: flex; align-items: center; gap: 5px; min-width: 0; height: 26px; }
  .brand { font-size: 11px; font-weight: 800; color: #5eead4; white-space: nowrap; }
  .spacer { flex: 1 1 auto; }
  button { border: 1px solid #334155; background: #182127; color: #e2e8f0; border-radius: 7px; height: 24px; padding: 0 8px; font-size: 11px; font-weight: 700; cursor: pointer; white-space: nowrap; }
  button:hover { border-color: #64748b; }
  button:disabled { opacity: 0.45; cursor: default; }
  #pause { border-color: #b45309; color: #fde68a; background: #3b2408; }
  #resume { border-color: #0f766e; color: #99f6e4; background: #0b2b29; }
  #external { max-width: 50%; text-overflow: ellipsis; overflow: hidden; }
  #bar:has(.sign-in) .brand { display: none; }
  #bar:has(.sign-in) #status { white-space: normal; line-height: 12px; max-height: 24px; }
  #external.sign-in { color: #99f6e4; background: #0b2b29; border-color: #0f766e; }
  #collapse { border-color: #475569; }
  #tabs { flex: 1 1 auto; display: flex; align-items: center; gap: 4px; overflow-x: auto; overflow-y: hidden; min-width: 0; }
  .tab { display: inline-flex; align-items: center; gap: 4px; max-width: 170px; min-width: 60px; height: 24px; padding: 0 5px 0 8px; border: 1px solid #334155; border-radius: 7px; background: #141c21; color: #94a3b8; font-size: 11px; cursor: pointer; flex: 0 0 auto; }
  .tab.active { border-color: #14b8a6; color: #f8fafc; background: #102a28; }
  .tab-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 120px; }
  .tab-close { border: 0; background: transparent; color: inherit; width: 16px; height: 16px; padding: 0; font-size: 12px; line-height: 16px; border-radius: 4px; }
  .tab-close:hover { background: rgba(148, 163, 184, 0.25); }
  #url { flex: 1 1 auto; min-width: 0; height: 24px; border-radius: 7px; border: 1px solid #334155; background: #0b1013; color: #f8fafc; padding: 0 8px; font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  #status { flex: 1 1 auto; min-width: 0; font-size: 10px; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #status.alert { color: #fca5a5; font-weight: 700; }
  #status.human { color: #fde68a; font-weight: 700; }
  /* Keep both controls reachable at the minimum 15% panel width. */
  @media (max-width: 320px) { .brand { display: none; } }
  @media (max-width: 350px) {
    #bar:has(.sign-in) #back, #bar:has(.sign-in) #forward, #bar:has(.sign-in) #reload { display: none; }
    #bar:has(.sign-in) button { padding-inline: 4px; }
  }
  @media (max-width: 180px) {
    #bar { padding-inline: 3px; }
    .row { gap: 2px; }
    button { font-size: 10px; padding-inline: 3px; }
  }
</style>
</head>
<body>
  <div id="bar">
    <div class="row">
      <span class="brand">helloovo · Co-Browser</span>
      <span id="status" role="status">Ready</span>
      <button id="pause" type="button" title="Pause agent control and take over">Pause</button>
      <button id="resume" type="button" title="Hand control back to the agent" hidden>Resume</button>
      <button id="collapse" type="button" title="Collapse Co-Browser">Collapse</button>
    </div>
    <div class="row">
      <button id="back" type="button" title="Back">‹</button>
      <button id="forward" type="button" title="Forward">›</button>
      <button id="reload" type="button" title="Reload">⟳</button>
      <input id="url" type="text" spellcheck="false" autocomplete="off" placeholder="https://…" />
      <button id="go" type="button">Go</button>
      <button id="external" type="button" title="Open in system browser" disabled>↗</button>
    </div>
    <div class="row">
      <div id="tabs"></div>
      <button id="new-tab" type="button" title="New tab">+</button>
    </div>
  </div>
  <script>
  (function () {
    var api = window.ovoDesktop;
    var statusEl = document.getElementById("status");
    var tabsEl = document.getElementById("tabs");
    var urlEl = document.getElementById("url");
    var backBtn = document.getElementById("back");
    var forwardBtn = document.getElementById("forward");
    var resumeBtn = document.getElementById("resume");
    var pauseBtn = document.getElementById("pause");
    var collapseBtn = document.getElementById("collapse");
    var reloadBtn = document.getElementById("reload");
    var external = document.getElementById("external");
    var zh = /^zh/i.test(window.navigator && window.navigator.language);
    var goBtn = document.getElementById("go");
    var newTabBtn = document.getElementById("new-tab");
    var state = { tabs: [], activeTabId: null, visible: true, takeover: "cooperative", agentLabel: null, takeoverDetail: null };

    function showError(method, err) {
      console.warn("Co-Browser toolbar action failed", method, err);
      statusEl.className = "alert";
      statusEl.textContent = method === "cobrowserSetVisible" ? "Unable to collapse. Try again." : "Browser action failed.";
    }

    function call(method) {
      try {
        if (!api || typeof api[method] !== "function") throw new Error("Desktop bridge unavailable");
        var result = api[method].apply(api, Array.prototype.slice.call(arguments, 1));
        if (result && typeof result.then === "function") result.then(render).catch(function (err) { showError(method, err); });
      } catch (err) { showError(method, err); }
    }

    function render(next) {
      if (next && typeof next === "object") state = next;
      var active = null;
      for (var i = 0; i < state.tabs.length; i += 1) {
        if (state.tabs[i].active) active = state.tabs[i];
      }
      if (active && document.activeElement !== urlEl) {
        urlEl.value = active.url && active.url !== "about:blank" ? active.url : "";
      }
      backBtn.disabled = !(active && active.canGoBack);
      forwardBtn.disabled = !(active && active.canGoForward);
      var signIn = active && active.signInSite;
      external.disabled = !signIn && !(active && /^https?:/i.test(active.url));
      external.textContent = signIn ? (zh ? "系统浏览器登录 ↗" : "Sign in externally ↗") : "↗";
      external.className = signIn ? "sign-in" : "";
      external.title = (zh ? "在系统浏览器打开" : "Open in system browser") + (signIn ? " · " + signIn : "");
      var human = state.takeover === "human_takeover";
      resumeBtn.hidden = !human;
      pauseBtn.hidden = human;
      statusEl.className = human ? "human" : "";
      if (signIn) {
        statusEl.textContent = zh ? "Google 登录状态只保留在系统浏览器" : "Google sign-in stays in your system browser";
        if (document.activeElement !== urlEl) urlEl.value = signIn;
      } else if (state.agentLabel) {
        statusEl.textContent = "Agent: " + state.agentLabel;
      } else if (human) {
        statusEl.textContent = "Paused — " + (state.takeoverDetail || state.takeoverReason || "human control");
      } else if (active && active.loading) {
        statusEl.textContent = "Loading…";
      } else if (active) {
        statusEl.textContent = (active.title || "Untitled") + " — " + (active.url || "");
      } else {
        statusEl.textContent = "No active tab";
      }
      statusEl.title = signIn ? statusEl.textContent : "";
      tabsEl.textContent = "";
      for (var j = 0; j < state.tabs.length; j += 1) {
        var tab = state.tabs[j];
        var tabEl = document.createElement("div");
        tabEl.className = "tab" + (tab.active ? " active" : "");
        var tabLabel = tab.signInSite || tab.title || (tab.url !== "about:blank" && tab.url) || (zh ? "新标签页" : "New tab");
        tabEl.title = tabLabel;
        var titleEl = document.createElement("span");
        titleEl.className = "tab-title";
        titleEl.textContent = tabLabel.slice(0, 80);
        var closeEl = document.createElement("button");
        closeEl.type = "button";
        closeEl.className = "tab-close";
        closeEl.textContent = "×";
        closeEl.title = "Close tab";
        (function (tabId) {
          tabEl.addEventListener("click", function () { call("cobrowserTabActivate", tabId); });
          closeEl.addEventListener("click", function (ev) { ev.stopPropagation(); call("cobrowserTabClose", tabId); });
        })(tab.id);
        tabEl.appendChild(titleEl);
        tabEl.appendChild(closeEl);
        tabsEl.appendChild(tabEl);
      }
    }

    function navigateFromInput() {
      var value = String(urlEl.value || "").trim();
      if (!value) return;
      call("cobrowserNavigate", value);
    }

    pauseBtn.addEventListener("click", function () { call("cobrowserPause"); });
    resumeBtn.addEventListener("click", function () { call("cobrowserHandBack"); });
    collapseBtn.addEventListener("click", function () { call("cobrowserSetVisible", false); });
    backBtn.addEventListener("click", function () { call("cobrowserGoBack"); });
    forwardBtn.addEventListener("click", function () { call("cobrowserGoForward"); });
    reloadBtn.addEventListener("click", function () { call("cobrowserReload"); });
    urlEl.addEventListener("focus", function () { urlEl.select(); });
    external.addEventListener("click", function () { call("cobrowserOpenExternal"); });
    goBtn.addEventListener("click", navigateFromInput);
    urlEl.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") { ev.preventDefault(); navigateFromInput(); }
    });
    newTabBtn.addEventListener("click", function () { call("cobrowserTabOpen", ""); });

    if (api) {
      if (typeof api.cobrowserState === "function") call("cobrowserState");
      if (typeof api.onCoBrowserStatus === "function") {
        api.onCoBrowserStatus(function (next) { render(next); });
      }
    }
  })();
  </script>
</body>
</html>`;
}

export function buildCobrowserToolbarDataUrl(): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildCobrowserToolbarHtml())}`;
}
