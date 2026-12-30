import { clampCobrowserWidthPercent, COBROWSER_SPLITTER_WIDTH } from "../main/cobrowser/layout";
import type { DesktopApi } from "./index";

type PanelApi = Pick<DesktopApi, "cobrowserSetVisible" | "cobrowserSetWidth">;

function createSplitter(api: PanelApi) {
  const handle = document.createElement("div");
  handle.id = "ovo-cobrowser-resizer";
  handle.title = "Drag to resize Co-Browser";
  handle.style.cssText = `position:fixed;top:0;bottom:0;width:${COBROWSER_SPLITTER_WIDTH}px;z-index:9999;cursor:col-resize;background:#1e293b;transition:background .12s ease;touch-action:none`;
  let pointer: number | null = null;
  let frame = 0;
  const release = () => {
    if (pointer !== null && handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
    pointer = null;
    handle.style.background = "#1e293b";
    window.removeEventListener("blur", release);
  };
  handle.onpointerenter = () => { if (pointer === null) handle.style.background = "#14b8a6"; };
  handle.onpointerleave = () => { if (pointer === null) handle.style.background = "#1e293b"; };
  handle.onpointerdown = (event) => {
    if (event.button !== 0 || pointer !== null) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    pointer = event.pointerId;
    handle.style.background = "#2dd4bf";
    window.addEventListener("blur", release);
  };
  handle.onpointermove = (event) => {
    if (event.pointerId !== pointer) return;
    const percent = clampCobrowserWidthPercent((1 - event.clientX / window.innerWidth) * 100);
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      void api.cobrowserSetWidth(percent).catch((error) => console.warn("Co-Browser resize failed", error));
    });
  };
  handle.onlostpointercapture = handle.onpointercancel = handle.onpointerup = release;
  return {
    handle,
    remove() {
      cancelAnimationFrame(frame);
      release();
      handle.remove();
    },
  };
}

let splitter: ReturnType<typeof createSplitter> | undefined;
let launcher: HTMLButtonElement | undefined;
let style: HTMLStyleElement | undefined;

// Runs only in the isolated host preload. Never evaluate a generated program in the page.
export function syncHostPanel(reserved: number | null, api: PanelApi): void {
  if (!style) {
    style = document.createElement("style");
    style.id = "ovo-cobrowser-layout-style";
    style.textContent = `
      body:has(#ovo-cobrowser-resizer) #root { padding-right: var(--ovo-browser-width) !important; box-sizing: border-box }
      body:has(#ovo-cobrowser-resizer) { overflow-x: hidden }
      #__helloovo_cobrowser_launcher__ {
        position:fixed;right:12px;top:62px;z-index:9998;display:flex;align-items:center;gap:6px;
        padding:6px 11px;border-radius:8px;border:1px solid #14b8a6;
        font:600 12px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;cursor:pointer;
        color:#f8fafc;background:#0e1113;box-shadow:0 8px 24px rgba(0,0,0,.35)
      }
      :root[data-theme="light"] #__helloovo_cobrowser_launcher__ {
        color:#0f172a;background:#fff;box-shadow:0 6px 18px rgba(15,23,42,.12)
      }
      body:has([data-ovo-cobrowser-trigger="1"]) #__helloovo_cobrowser_launcher__ { display:none }
    `;
    document.head.append(style);
  }
  const root = document.documentElement.style;
  if (reserved !== null && reserved > 0) {
    launcher?.remove();
    root.setProperty("--ovo-browser-width", `${reserved}px`);
    splitter ??= createSplitter(api);
    if (!splitter.handle.isConnected) document.body.append(splitter.handle);
    splitter.handle.style.right = `${Math.max(0, reserved - COBROWSER_SPLITTER_WIDTH)}px`;
    return;
  }

  root.removeProperty("--ovo-browser-width");
  splitter?.remove();
  splitter = undefined;
  if (reserved === null || /^\/(auth|setup|desktop-auth)(\/|$)/.test(location.pathname)) {
    launcher?.remove();
    return;
  }
  if (!launcher) {
    launcher = document.createElement("button");
    launcher.id = "__helloovo_cobrowser_launcher__";
    launcher.type = "button";
    launcher.textContent = "🌐 Browser";
    launcher.title = "Open helloovo Co-Browser";
    launcher.onclick = () => {
      void api.cobrowserSetVisible(true).catch((error) => console.warn("Co-Browser open failed", error));
    };
  }
  if (!launcher.isConnected) document.body.append(launcher);
}
