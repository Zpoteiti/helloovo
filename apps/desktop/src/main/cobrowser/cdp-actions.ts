/**
 * CDP 1.3 action planning + AX tree condensation + pure helpers.
 * No Electron imports so everything here is unit-testable in Node.
 */

export interface CdpCommand {
  method: string;
  params?: Record<string, unknown>;
}

export const COBROWSER_ACTIONS = [
  "open",
  "navigate",
  "snapshot",
  "click",
  "type",
  "press",
  "scroll",
  "screenshot",
  "tabs.list",
  "tabs.open",
  "tabs.close",
  "wait",
  "evaluate",
] as const;

export type CobrowserAction = (typeof COBROWSER_ACTIONS)[number];

export interface ActionPlan {
  commands: CdpCommand[];
  managerLevel: boolean;
}

export interface AxBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CondensedAxNode {
  /** Stable element reference ID (e1, e2, ...) used by click/type tools. */
  ref: string;
  role?: string;
  name?: string;
  value?: string;
  backendDOMNodeId?: number;
  bounds?: AxBounds;
}

export function isCobrowserAction(value: string): value is CobrowserAction {
  return (COBROWSER_ACTIONS as readonly string[]).includes(value);
}

const KEY_CODES: Record<string, { keyCode: number; key: string }> = {
  enter: { keyCode: 13, key: "Enter" },
  tab: { keyCode: 9, key: "Tab" },
  escape: { keyCode: 27, key: "Escape" },
  space: { keyCode: 32, key: " " },
  backspace: { keyCode: 8, key: "Backspace" },
  arrowup: { keyCode: 38, key: "ArrowUp" },
  arrowdown: { keyCode: 40, key: "ArrowDown" },
  arrowleft: { keyCode: 37, key: "ArrowLeft" },
  arrowright: { keyCode: 39, key: "ArrowRight" },
};

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clampQuality(quality: number): number {
  return Math.min(100, Math.max(1, Math.round(quality)));
}

function isAllowedBrowserUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function planAction(action: string, payload: Record<string, unknown>): ActionPlan {
  switch (action) {
    case "open":
    case "navigate": {
      const rawUrl = typeof payload.url === "string" ? payload.url.trim() : "";
      if (!isAllowedBrowserUrl(rawUrl)) return { commands: [], managerLevel: true };
      return {
        commands: [{ method: "Page.navigate", params: { url: rawUrl } }],
        managerLevel: false,
      };
    }
    case "snapshot":
      return {
        commands: [
          { method: "Accessibility.enable" },
          { method: "Accessibility.getFullAXTree" },
        ],
        managerLevel: false,
      };
    case "click": {
      const x = num(payload.x);
      const y = num(payload.y);
      return {
        commands: [
          {
            method: "Input.dispatchMouseEvent",
            params: { type: "mousePressed", x, y, button: "left", clickCount: 1 },
          },
          {
            method: "Input.dispatchMouseEvent",
            params: { type: "mouseReleased", x, y, button: "left", clickCount: 1 },
          },
        ],
        managerLevel: false,
      };
    }
    case "type": {
      const text = typeof payload.text === "string" ? payload.text : "";
      return {
        commands: [{ method: "Input.insertText", params: { text } }],
        managerLevel: false,
      };
    }
    case "press": {
      const key = String(payload.key ?? "").toLowerCase();
      const mapped = KEY_CODES[key];
      if (mapped) {
        return {
          commands: [
            {
              method: "Input.dispatchKeyEvent",
              params: {
                type: "keyDown",
                key: mapped.key,
                windowsVirtualKeyCode: mapped.keyCode,
                nativeVirtualKeyCode: mapped.keyCode,
              },
            },
            {
              method: "Input.dispatchKeyEvent",
              params: {
                type: "keyUp",
                key: mapped.key,
                windowsVirtualKeyCode: mapped.keyCode,
                nativeVirtualKeyCode: mapped.keyCode,
              },
            },
          ],
          managerLevel: false,
        };
      }
      const character = key.length > 0 ? key : " ";
      return {
        commands: [
          {
            method: "Input.dispatchKeyEvent",
            params: {
              type: "keyDown",
              key: character,
              windowsVirtualKeyCode: character.charCodeAt(0),
              nativeVirtualKeyCode: character.charCodeAt(0),
            },
          },
          { method: "Input.insertText", params: { text: character } },
          {
            method: "Input.dispatchKeyEvent",
            params: {
              type: "keyUp",
              key: character,
              windowsVirtualKeyCode: character.charCodeAt(0),
              nativeVirtualKeyCode: character.charCodeAt(0),
            },
          },
        ],
        managerLevel: false,
      };
    }
    case "scroll": {
      const deltaX = num(payload.deltaX) ?? 0;
      const deltaY = num(payload.deltaY) ?? 0;
      return {
        commands: [
          {
            method: "Input.dispatchMouseEvent",
            params: {
              type: "mouseWheel",
              x: num(payload.x) ?? 0,
              y: num(payload.y) ?? 0,
              deltaX,
              deltaY,
            },
          },
        ],
        managerLevel: false,
      };
    }
    case "screenshot": {
      const quality = num(payload.quality);
      return {
        commands: [
          {
            method: "Page.captureScreenshot",
            params: {
              format: "jpeg",
              quality: quality !== undefined ? clampQuality(quality) : 75,
            },
          },
        ],
        managerLevel: false,
      };
    }
    case "evaluate":
    case "tabs.list":
    case "tabs.open":
    case "tabs.close":
    case "wait":
    default:
      return { commands: [], managerLevel: true };
  }
}

const NOISY_ROLES = new Set(["generic", "none", "InlineTextBox", "LineBreak"]);

const INTERACTIVE_ROLES = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "switch",
  "slider",
  "spinbutton",
  "treeitem",
]);

export interface CondenseAxOptions {
  interactive?: boolean;
}

function axString(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = (value as { value?: unknown }).value;
  if (typeof raw === "string") return raw.trim().length > 0 ? raw : undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return undefined;
}

export function axBounds(value: unknown): AxBounds | undefined {
  if (!value || typeof value !== "object") return undefined;
  const box = value as Record<string, unknown>;
  if (
    typeof box.x === "number" &&
    typeof box.y === "number" &&
    typeof box.width === "number" &&
    typeof box.height === "number" &&
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    Number.isFinite(box.width) &&
    Number.isFinite(box.height)
  ) {
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  }
  return undefined;
}

export function quadToBounds(quad: unknown): AxBounds | null {
  if (!Array.isArray(quad) || quad.length < 8) return null;
  const [x1, y1, x2, y2, x3, y3, x4, y4] = quad.slice(0, 8).map(Number);
  if (
    !Number.isFinite(x1) ||
    !Number.isFinite(y1) ||
    !Number.isFinite(x2) ||
    !Number.isFinite(y2) ||
    !Number.isFinite(x3) ||
    !Number.isFinite(y3) ||
    !Number.isFinite(x4) ||
    !Number.isFinite(y4)
  ) {
    return null;
  }
  const minX = Math.min(x1!, x2!, x3!, x4!);
  const minY = Math.min(y1!, y2!, y3!, y4!);
  const maxX = Math.max(x1!, x2!, x3!, x4!);
  const maxY = Math.max(y1!, y2!, y3!, y4!);
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

export function boxModelToBounds(
  result: Record<string, unknown> | undefined,
): AxBounds | null {
  const model = (
    result as {
      model?: { border?: unknown; content?: unknown; padding?: unknown };
    } | undefined
  )?.model;
  if (!model) return null;
  return quadToBounds(model.border ?? model.content ?? model.padding);
}

/**
 * Condense an Accessibility.getFullAXTree payload into stable ref-addressed
 * nodes: `{ ref: "e1", role, name, value?, backendDOMNodeId?, bounds? }`.
 * Bounds may be present on the AX node or filled after DOM.getBoxModel by the
 * manager; the LLM receives exact coordinates alongside every ref.
 */
export function condenseAxTree(
  axTree: unknown,
  maxNodes = 250,
  options: CondenseAxOptions = {},
): CondensedAxNode[] {
  const nodes = (axTree as { nodes?: Array<Record<string, unknown>> })?.nodes ?? [];
  const condensed: CondensedAxNode[] = [];
  const interactiveOnly = options.interactive === true;
  for (const node of nodes) {
    if (condensed.length >= maxNodes) break;
    if (!node || typeof node !== "object") continue;
    if (node.ignored === true) continue;
    const role = axString(node.role);
    const name = axString(node.name);
    const value = axString(node.value);
    const hasContent = name !== undefined || value !== undefined;
    if (interactiveOnly && (!role || !INTERACTIVE_ROLES.has(role))) continue;
    if (role !== undefined && NOISY_ROLES.has(role) && !hasContent) continue;
    if (role === undefined && !hasContent) continue;
    const item: CondensedAxNode = {
      ref: `e${condensed.length + 1}`,
      role,
      name,
    };
    if (value !== undefined) item.value = value;
    if (
      typeof node.backendDOMNodeId === "number" &&
      Number.isFinite(node.backendDOMNodeId)
    ) {
      item.backendDOMNodeId = node.backendDOMNodeId;
    }
    const bounds = axBounds(node.bounds) ?? axBounds(node.boundingBox);
    if (bounds !== undefined) item.bounds = bounds;
    condensed.push(item);
  }
  return condensed;
}

/**
 * Parse a ref-based click payload: `text: "ref:e12"` (or `"e12"`), with `key`
 * as a backwards-compatible fallback. Returns canonical `"e12"` or null.
 */
export function parseRefFromPayload(payload: Record<string, unknown>): string | null {
  for (const candidate of [payload.text, payload.key, payload.ref]) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    const match = /^(?:ref:)?(e\d+)$/i.exec(trimmed);
    if (match && match[1]) return match[1].toLowerCase();
  }
  return null;
}

export function wrapEvaluateExpression(script: string): string {
  const looksLikeStatements =
    /\breturn\b/.test(script) || script.includes(";") || script.includes("\n");
  if (looksLikeStatements) return `(async () => { ${script}\n })()`;
  return `(async () => { return (${script}); })()`;
}

export const LOAD_CONDITION_EXPRESSION = 'document.readyState === "complete"';

export function buildWaitConditionExpression(opts: {
  selector?: string;
  text?: string;
  url?: string;
}): string {
  const checks: string[] = [];
  if (opts.selector) {
    checks.push(
      "(() => {" +
        `try { const el = document.querySelector(${JSON.stringify(opts.selector)});` +
        " if (!el) return false;" +
        ' if (window.getComputedStyle(el).visibility === "hidden") return false;' +
        " return el.offsetParent !== null || el.getClientRects().length > 0;" +
        "} catch { return false; }" +
        "})()",
    );
  }
  if (opts.text) {
    checks.push(
      `(document.body !== null && document.body !== undefined && document.body.innerText.includes(${JSON.stringify(opts.text)}))`,
    );
  }
  if (opts.url) {
    checks.push(`window.location.href.includes(${JSON.stringify(opts.url)})`);
  }
  return checks.length > 0 ? checks.join(" && ") : LOAD_CONDITION_EXPRESSION;
}

export function buildSelectorValidityExpression(selector: string): string {
  return (
    "(() => { try { document.querySelector(" +
    JSON.stringify(selector) +
    "); return true; } catch { return false; } })()"
  );
}

export interface TruncatedEvaluateValue {
  value: unknown;
  truncated: boolean;
}

const utf8 = new TextEncoder();

function jsonByteLength(value: unknown): number {
  const encoded = JSON.stringify(value);
  return encoded === undefined ? 0 : utf8.encode(encoded).length;
}

function largestFittingPrefix(total: number, fits: (count: number) => boolean): number {
  let low = 0;
  let high = total;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

const WRAPPER_BUDGET = 8;

export function truncateEvaluateValue(
  value: unknown,
  maxBytes = 32768,
): TruncatedEvaluateValue {
  if (jsonByteLength(value) <= maxBytes) return { value, truncated: false };
  const budget = Math.max(1, maxBytes);
  if (typeof value === "string") {
    const keep = largestFittingPrefix(
      value.length,
      (count) => jsonByteLength(value.slice(0, count)) <= budget,
    );
    return { value: value.slice(0, keep), truncated: true };
  }
  if (Array.isArray(value)) {
    const keep = largestFittingPrefix(
      value.length,
      (count) => jsonByteLength(value.slice(0, count)) <= budget,
    );
    if (keep > 0) return { value: value.slice(0, keep), truncated: true };
    return {
      value: [truncateEvaluateValue(value[0], budget - WRAPPER_BUDGET).value],
      truncated: true,
    };
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const keep = largestFittingPrefix(
      entries.length,
      (count) => jsonByteLength(Object.fromEntries(entries.slice(0, count))) <= budget,
    );
    if (keep > 0) {
      return { value: Object.fromEntries(entries.slice(0, keep)), truncated: true };
    }
    const [firstKey, firstValue] = entries[0] ?? ["value", null];
    return {
      value: {
        [firstKey]: truncateEvaluateValue(firstValue, budget - WRAPPER_BUDGET).value,
      },
      truncated: true,
    };
  }
  return { value, truncated: true };
}

/** Strip Electron / helloovo tokens from the UA. */
export function normalizeUserAgent(ua: string): string {
  return ua
    .replace(/\s*(?:Electron|helloovo)\/[^\s]*/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}
