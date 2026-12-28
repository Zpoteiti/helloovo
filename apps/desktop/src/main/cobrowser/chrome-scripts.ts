/**
 * Host-renderer DOM script builders for the Co-Browser reserved layout,
 * drag-to-resize splitter handle, and collapsed floating launcher pill.
 */

export const LAUNCHER_ID = "__helloovo_cobrowser_launcher__";

export function buildEnsureLauncherScript(): string {
  return `(() => {
    if (location.protocol === "data:") return false;
    const existing = window.ovoDesktop;
    if (!existing || typeof existing.cobrowserSetVisible !== "function") return false;
    const id = ${JSON.stringify(LAUNCHER_ID)};
    const observerKey = "__ovoCobrowserLauncherObserver";
    const applyTheme = (el) => {
      const isLight = document.documentElement.dataset.theme === "light";
      el.style.background = isLight ? "#ffffff" : "#0e1113";
      el.style.color = isLight ? "#0f172a" : "#f8fafc";
      el.style.boxShadow = isLight ? "0 6px 18px rgba(15,23,42,.12)" : "0 8px 24px rgba(0,0,0,.35)";
    };
    const syncVisibility = () => {
      const el = document.getElementById(id);
      if (!el) return;
      const onAuthOrSetup = /^\/(auth|setup|desktop-auth)(\/|$)/.test(location.pathname);
      const hasInline = Boolean(document.querySelector('[data-ovo-cobrowser-trigger="1"]'));
      el.style.display = onAuthOrSetup || hasInline ? "none" : "flex";
      applyTheme(el);
    };
    let btn = document.getElementById(id);
    if (!btn) {
      btn = document.createElement("button");
      btn.id = id;
      btn.type = "button";
      btn.textContent = "🌐 Browser";
      btn.title = "Open helloovo Co-Browser";
      btn.style.cssText = "position:fixed;right:12px;top:62px;z-index:9998;display:flex;align-items:center;gap:6px;padding:6px 11px;border-radius:8px;border:1px solid #14b8a6;font:600 12px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;cursor:pointer;";
      applyTheme(btn);
      btn.addEventListener("click", () => { window.ovoDesktop.cobrowserSetVisible(true); });
      document.body.appendChild(btn);
    }
    syncVisibility();
    if (!window[observerKey]) {
      let scheduled = false;
      const observer = new MutationObserver(() => {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(() => {
          scheduled = false;
          syncVisibility();
        });
      });
      observer.observe(document.body, { childList: true, subtree: true });
      window[observerKey] = observer;
    }
    return true;
  })()`;
}

export function buildRemoveLauncherScript(): string {
  return `(() => {
    const observerKey = "__ovoCobrowserLauncherObserver";
    const observer = window[observerKey];
    if (observer && typeof observer.disconnect === "function") {
      observer.disconnect();
      delete window[observerKey];
    }
    const el = document.getElementById(${JSON.stringify(LAUNCHER_ID)});
    if (el) el.remove();
    return true;
  })()`;
}

export function buildSyncHostChromeScript(reserved: number, visible: boolean): string {
  const launcherScript = visible
    ? buildRemoveLauncherScript()
    : buildEnsureLauncherScript();
  return `(() => {
    if (location.protocol === "data:") return false;
    const styleId = "ovo-cobrowser-layout-style";
    let style = document.getElementById(styleId);
    if (${reserved} > 0) {
      if (!style) {
        style = document.createElement("style");
        style.id = styleId;
        document.head.appendChild(style);
      }
      style.textContent = "#root { padding-right: ${reserved}px !important; box-sizing: border-box; } body { overflow-x: hidden; }";
    } else if (style) {
      style.remove();
    }
    const resizerId = "ovo-cobrowser-resizer";
    const existingResizer = document.getElementById(resizerId);
    if (${visible ? "true" : "false"} && ${reserved} > 0 && window.ovoDesktop && typeof window.ovoDesktop.cobrowserSetWidth === "function") {
      let handle = existingResizer;
      if (!handle) {
        handle = document.createElement("div");
        handle.id = resizerId;
        handle.title = "Drag to resize Co-Browser";
        handle.style.cssText = "position:fixed;top:0;bottom:0;width:6px;z-index:9999;cursor:col-resize;background:#1e293b;transition:background .12s ease;touch-action:none;";
        handle.addEventListener("pointerenter", () => { if (!handle.dataset.dragging) handle.style.background = "#14b8a6"; });
        handle.addEventListener("pointerleave", () => { if (!handle.dataset.dragging) handle.style.background = "#1e293b"; });
        let rafPending = false;
        let latestPct = 42;
        let overlay = null;
        const cleanupDrag = (ev) => {
          if (!handle.dataset.dragging) return;
          delete handle.dataset.dragging;
          handle.style.background = "#1e293b";
          if (overlay) { overlay.remove(); overlay = null; }
          try { if (ev && ev.pointerId !== undefined) handle.releasePointerCapture(ev.pointerId); } catch {}
        };
        const updateWidth = (clientX) => {
          const w = window.innerWidth || 1;
          const pct = Math.min(80, Math.max(15, ((w - clientX) / w) * 100));
          latestPct = pct;
          if (rafPending) return;
          rafPending = true;
          requestAnimationFrame(() => {
            rafPending = false;
            void window.ovoDesktop.cobrowserSetWidth(latestPct);
          });
        };
        handle.addEventListener("pointerdown", (ev) => {
          if (ev.button !== 0) return;
          ev.preventDefault();
          handle.dataset.dragging = "1";
          handle.style.background = "#2dd4bf";
          overlay = document.createElement("div");
          overlay.style.cssText = "position:fixed;inset:0;z-index:10000;cursor:col-resize;background:transparent;";
          document.body.appendChild(overlay);
          try { handle.setPointerCapture(ev.pointerId); } catch {}
        });
        handle.addEventListener("pointermove", (ev) => {
          if (!handle.dataset.dragging) return;
          updateWidth(ev.clientX);
        });
        handle.addEventListener("pointerup", cleanupDrag);
        handle.addEventListener("pointercancel", cleanupDrag);
        window.addEventListener("blur", () => cleanupDrag(null));
        document.body.appendChild(handle);
      }
      handle.style.right = Math.max(0, ${reserved} - 6) + "px";
    } else if (existingResizer) {
      existingResizer.remove();
    }
    ${launcherScript}
    return true;
  })()`;
}
