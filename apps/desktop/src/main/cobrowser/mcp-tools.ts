/**
 * Co-Browser MCP tool definitions registered on the embedded daemon's MCP
 * server. Every tool carries an explicit Zod raw shape so the MCP SDK emits a
 * valid, non-empty JSON Schema (`inputSchema`) that the cloud brain can
 * discover through tool_search/call_tool.
 */

import type { DaemonToolDefinition } from "@helloovo/daemon";
import { z } from "zod";

export interface CobrowserToolTarget {
  action(action: string, payload?: Record<string, unknown>): Promise<unknown>;
}

const tabId = z.string().min(1).max(100).describe("Target co-browser tab id (defaults to the active tab).");

export function createCobrowserToolDefinitions(
  target: CobrowserToolTarget,
): DaemonToolDefinition[] {
  const call = (action: string, args: Record<string, unknown>) => target.action(action, args);
  return [
    {
      name: "cobrowser_open",
      description:
        "Open a URL (http/https) in the isolated Co-Browser panel and wait for the page to finish loading.",
      inputSchema: {
        url: z.string().min(1).max(4096).describe("Absolute http/https URL to navigate to."),
        tabId: tabId.optional(),
      },
      handler: (args) => call("open", args),
    },
    {
      name: "cobrowser_snapshot",
      description:
        "Return a condensed accessibility tree with stable element ref IDs (e1, e2, ...) and bounding-box coordinates for canvas clicks and typing. Pass interactive: true on dense pages to keep only clickable/editable controls.",
      inputSchema: {
        tabId: tabId.optional(),
        interactive: z.boolean().optional().describe("When true, include only interactive controls (links, buttons, inputs, tabs)."),
        maxNodes: z.number().int().min(1).max(500).optional().describe("Maximum nodes to return."),
      },
      handler: (args) => call("snapshot", args),
    },
    {
      name: "cobrowser_click",
      description:
        "Click an element by snapshot ref (e.g. e12) or by page coordinates x/y. Waits for any resulting page load before returning.",
      inputSchema: {
        ref: z.string().min(1).max(32).optional().describe("Element ref from cobrowser_snapshot, e.g. e12."),
        x: z.number().finite().optional().describe("X coordinate in CSS pixels."),
        y: z.number().finite().optional().describe("Y coordinate in CSS pixels."),
        tabId: tabId.optional(),
      },
      handler: (args) => {
        const payload: Record<string, unknown> = { ...args };
        if (typeof args.ref === "string" && !args.ref.startsWith("ref:")) {
          payload.text = `ref:${args.ref}`;
        } else if (typeof args.ref === "string") {
          payload.text = args.ref;
        }
        return call("click", payload);
      },
    },
    {
      name: "cobrowser_type",
      description: "Insert text into the currently focused element in the active Co-Browser tab.",
      inputSchema: {
        text: z.string().describe("Text to insert."),
        tabId: tabId.optional(),
      },
      handler: (args) => call("type", args),
    },
    {
      name: "cobrowser_press",
      description: "Press a keyboard key (e.g. Enter, Tab, Escape, ArrowDown) in the active Co-Browser tab.",
      inputSchema: {
        key: z.string().min(1).max(32).describe("Key name or single character."),
        tabId: tabId.optional(),
      },
      handler: (args) => call("press", args),
    },
    {
      name: "cobrowser_scroll",
      description: "Scroll the active Co-Browser tab by pixel deltas.",
      inputSchema: {
        deltaX: z.number().finite().optional().describe("Horizontal scroll delta in pixels."),
        deltaY: z.number().finite().optional().describe("Vertical scroll delta in pixels."),
        x: z.number().finite().optional().describe("Anchor X coordinate."),
        y: z.number().finite().optional().describe("Anchor Y coordinate."),
        tabId: tabId.optional(),
      },
      handler: (args) => call("scroll", args),
    },
    {
      name: "cobrowser_screenshot",
      description:
        "Capture the active Co-Browser tab as an image. Returns base64 image data in `data` plus mime/format/width/height/byte metadata.",
      inputSchema: {
        quality: z.number().int().min(1).max(100).optional().describe("JPEG quality 1-100."),
        tabId: tabId.optional(),
      },
      handler: (args) => call("screenshot", args),
    },
    {
      name: "cobrowser_tabs_list",
      description: "List all Co-Browser tabs with their URLs, titles, loading state, and which tab is active.",
      inputSchema: {
        includeDetails: z.boolean().optional().describe("Include URL/title/loading details (default true)."),
      },
      handler: (args) => call("tabs.list", args),
    },
    {
      name: "cobrowser_tabs_open",
      description: "Open a new Co-Browser tab (about:blank when no URL is given) and make it active.",
      inputSchema: {
        url: z.string().max(4096).optional().describe("Optional http/https URL for the new tab."),
      },
      handler: (args) => call("tabs.open", args),
    },
    {
      name: "cobrowser_tabs_close",
      description: "Close a Co-Browser tab by id (defaults to the active tab).",
      inputSchema: {
        tabId: tabId.optional(),
      },
      handler: (args) => call("tabs.close", args),
    },
    {
      name: "cobrowser_wait",
      description:
        "Wait for the page to load, a CSS selector to appear, visible text, a URL fragment, or a fixed number of milliseconds.",
      inputSchema: {
        selector: z.string().max(1024).optional().describe("CSS selector to wait for."),
        text: z.string().max(1024).optional().describe("Visible text to wait for."),
        url: z.string().max(1024).optional().describe("URL fragment to wait for."),
        ms: z.number().int().min(0).max(30000).optional().describe("Timeout budget in milliseconds."),
        tabId: tabId.optional(),
      },
      handler: (args) => call("wait", args),
    },
    {
      name: "cobrowser_evaluate",
      description:
        "Evaluate an async JavaScript expression in the active Co-Browser tab and return its JSON value (bounded/truncated).",
      inputSchema: {
        script: z.string().min(1).max(16000).describe("JavaScript expression or statements to evaluate."),
        tabId: tabId.optional(),
      },
      handler: (args) => call("evaluate", args),
    },
  ];
}
