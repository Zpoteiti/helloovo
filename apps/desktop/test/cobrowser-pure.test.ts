import { describe, expect, it } from "vitest";
import {
  COBROWSER_ACTIONS,
  boxModelToBounds,
  buildSelectorValidityExpression,
  buildWaitConditionExpression,
  condenseAxTree,
  isCobrowserAction,
  normalizeUserAgent,
  parseRefFromPayload,
  planAction,
  truncateEvaluateValue,
  wrapEvaluateExpression,
} from "../src/main/cobrowser/cdp-actions";
import { detectSensitivePage } from "../src/main/cobrowser/heuristics";
import { clearInspect, inspectNodeToElement, startInspect, type SendCdp } from "../src/main/cobrowser/inspector";
import { computeCobrowserLayout, clampCobrowserWidthPercent } from "../src/main/cobrowser/layout";
import {
  buildClearOverlayExpression,
  buildExtractPageContextExpression,
  buildShowOverlayExpression,
} from "../src/main/cobrowser/overlay";
import { TakeoverLock } from "../src/main/cobrowser/takeover";
import { buildCobrowserToolbarHtml } from "../src/main/cobrowser/toolbar-html";

describe("Co-Browser CDP action planning", () => {
  it("covers the full action vocabulary", () => {
    expect([...COBROWSER_ACTIONS].sort()).toEqual(
      [
        "click",
        "evaluate",
        "navigate",
        "open",
        "press",
        "scroll",
        "screenshot",
        "snapshot",
        "tabs.close",
        "tabs.list",
        "tabs.open",
        "type",
        "wait",
      ].sort(),
    );
    for (const action of COBROWSER_ACTIONS) expect(isCobrowserAction(action)).toBe(true);
    expect(isCobrowserAction("teleport")).toBe(false);
  });

  it("plans navigate, click, type, press, scroll, screenshot", () => {
    expect(planAction("navigate", { url: "https://example.com" }).commands[0]).toEqual({
      method: "Page.navigate",
      params: { url: "https://example.com" },
    });
    expect(planAction("click", { x: 10, y: 20 }).commands[0]?.params).toMatchObject({
      type: "mousePressed",
      x: 10,
      y: 20,
    });
    expect(planAction("type", { text: "hi" }).commands[0]).toEqual({
      method: "Input.insertText",
      params: { text: "hi" },
    });
    expect(planAction("press", { key: "Enter" }).commands[0]?.params).toMatchObject({
      type: "keyDown",
      key: "Enter",
    });
    expect(planAction("scroll", { deltaY: 300 }).commands[0]?.params).toMatchObject({
      type: "mouseWheel",
      deltaY: 300,
    });
    expect(planAction("screenshot", {}).commands[0]?.params).toEqual({
      format: "jpeg",
      quality: 75,
    });
    expect(planAction("screenshot", { quality: 500 }).commands[0]?.params).toEqual({
      format: "jpeg",
      quality: 100,
    });
    expect(planAction("evaluate", { script: "1" })).toEqual({ commands: [], managerLevel: true });
  });
});

describe("AX tree condensation with refs + bounds", () => {
  it("emits stable ref IDs and bounding boxes while filtering noise", () => {
    const axPayload = {
      nodes: [
        { role: { value: "WebArea" }, name: { value: "Login" } },
        {
          role: { value: "button" },
          name: { value: "Sign in" },
          backendDOMNodeId: 42,
          bounds: { x: 10, y: 20, width: 100, height: 32 },
        },
        {
          role: { value: "textbox" },
          name: { value: "Email" },
          value: { value: "me@example.com" },
          backendDOMNodeId: 43,
        },
        { role: { value: "generic" } },
        { ignored: true, role: { value: "button" }, name: { value: "Hidden" } },
      ],
    };
    const tree = condenseAxTree(axPayload);
    expect(tree).toEqual([
      { ref: "e1", role: "WebArea", name: "Login" },
      {
        ref: "e2",
        role: "button",
        name: "Sign in",
        backendDOMNodeId: 42,
        bounds: { x: 10, y: 20, width: 100, height: 32 },
      },
      {
        ref: "e3",
        role: "textbox",
        name: "Email",
        value: "me@example.com",
        backendDOMNodeId: 43,
      },
    ]);
    expect(condenseAxTree(axPayload, 2).map((node) => node.ref)).toEqual(["e1", "e2"]);
    expect(condenseAxTree(axPayload, 10, { interactive: true }).map((node) => node.role)).toEqual([
      "button",
      "textbox",
    ]);
  });

  it("converts DOM.getBoxModel quads into bounds", () => {
    const bounds = boxModelToBounds({
      model: { border: [100, 200, 340, 200, 340, 248, 100, 248] },
    });
    expect(bounds).toEqual({ x: 100, y: 200, width: 240, height: 48 });
    expect(boxModelToBounds({})).toBeNull();
  });

  it("parses refs (ref:eN and bare eN) plus helper expressions", () => {
    expect(parseRefFromPayload({ text: "ref:e12" })).toBe("e12");
    expect(parseRefFromPayload({ ref: "E3" })).toBe("e3");
    expect(parseRefFromPayload({ key: "ref:e7" })).toBe("e7");
    expect(parseRefFromPayload({ x: 1, y: 2 })).toBeNull();
    expect(wrapEvaluateExpression("document.title")).toContain("return (document.title)");
    expect(wrapEvaluateExpression("const a = 1; return a;")).toContain("const a = 1");
    expect(buildWaitConditionExpression({ selector: "#a", text: "Hello", url: "/x" })).toContain(
      "document.querySelector(\"#a\")",
    );
    expect(buildSelectorValidityExpression("#a")).toContain("return true");
    expect(truncateEvaluateValue({ a: "0123456789" }, 12).truncated).toBe(true);
    expect(normalizeUserAgent("Mozilla/5.0 helloovo/0.1.0 Electron/36.4.0 Chrome/136")).toBe(
      "Mozilla/5.0 Chrome/136",
    );
  });
});

describe("takeover / pause / stop lock and sensitive heuristics", () => {
  it("pauses agent actions under human takeover, pause and stop", () => {
    const lock = new TakeoverLock();
    expect(lock.guard().allowed).toBe(true);
    lock.takeover("paused", "Paused by user");
    const guard = lock.guard();
    expect(guard.allowed).toBe(false);
    expect(guard.reason?.code).toBe("human_takeover_active");
    expect(lock.reason).toBe("paused");
    lock.handBack();
    expect(lock.guard().allowed).toBe(true);
    lock.takeover("stopped", "Stopped by user");
    expect(lock.guard().allowed).toBe(false);
    expect(lock.detail).toContain("Stopped");
  });

  it("detects sensitive pages narrowly", () => {
    expect(detectSensitivePage({ url: "https://example.com/recaptcha" }).kind).toBe("captcha");
    expect(
      detectSensitivePage({ url: "https://example.com/login", hasPasswordField: true }).kind,
    ).toBe("login");
    expect(
      detectSensitivePage({ url: "https://shop.example.com/checkout" }).kind,
    ).toBe("payment");
    expect(
      detectSensitivePage({
        url: "https://example.com/blog/how-to-enable-2fa",
        title: "How to enable 2FA",
        textSnippet: "A guide about two-factor authentication",
      }).triggered,
    ).toBe(false);
  });
});

describe("Co-Browser layout never covers chat", () => {
  it("uses a host tab viewport without reserving the same width twice", () => {
    const viewportBounds = { x: 700, y: 44, width: 500, height: 756 };
    const props = { windowWidth: 1200, windowHeight: 800, widthPercent: 40, visible: true };
    const layout = computeCobrowserLayout({ ...props, viewportBounds: { ...viewportBounds, hostManaged: true } });
    expect(layout.reservedRightPx).toBe(0);
    expect(layout.panel).toEqual(viewportBounds);
    expect(layout.toolbar).toEqual({ x: 700, y: 44, width: 500, height: 96 });
    expect(layout.page).toEqual({ x: 700, y: 140, width: 500, height: 660 });
    const covered = computeCobrowserLayout({ ...props, viewportBounds: { ...viewportBounds, hostManaged: true, width: 0, height: 0 } });
    expect(covered.toolbar.height + covered.page.height).toBe(0);
  });

  it("reserves right-side space and stacks toolbar above the page view", () => {
    const layout = computeCobrowserLayout({
      windowWidth: 1200,
      windowHeight: 800,
      widthPercent: 40,
      visible: true,
    });
    expect(layout.panelWidthPx).toBe(480);
    expect(layout.reservedRightPx).toBe(480);
    expect(layout.panel).toEqual({ x: 720, y: 0, width: 480, height: 800 });
    expect(layout.panel.x + layout.panel.width).toBeLessThanOrEqual(1200);
    expect(layout.toolbar).toEqual({ x: 726, y: 0, width: 474, height: 96 });
    expect(layout.page).toEqual({ x: 726, y: 96, width: 474, height: 704 });
    expect(layout.page.y).toBeGreaterThanOrEqual(layout.toolbar.height);

    const hidden = computeCobrowserLayout({
      windowWidth: 1200,
      windowHeight: 800,
      widthPercent: 40,
      visible: false,
    });
    expect(hidden.reservedRightPx).toBe(0);
    expect(hidden.panel.width).toBe(0);
    expect(clampCobrowserWidthPercent(1)).toBe(15);
    expect(clampCobrowserWidthPercent(999)).toBe(80);
  });

  it("toolbar exposes tab list, URL bar and simplified Pause/Resume/Collapse", () => {
    const html = buildCobrowserToolbarHtml();
    for (const needle of [
      "Pause",
      "Resume",
      "Collapse",
      "cobrowserPause",
      "cobrowserHandBack",
      "cobrowserSetVisible",
      "cobrowserNavigate",
      "cobrowserTabActivate",
      "cobrowserTabClose",
      "textContent",
      "Content-Security-Policy",
    ]) {
      expect(html).toContain(needle);
    }
    expect(html).not.toContain('id="takeover"');
    expect(html).not.toContain('id="stop"');
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("<!--");
  });
});

describe("presence overlay + inspector", () => {
  it("builds a non-intercepting overlay expression and clears it", () => {
    const show = buildShowOverlayExpression({
      label: "Clicking Sign in",
      box: { x: 10, y: 20, width: 100, height: 40 },
      point: { x: 60, y: 40 },
    });
    expect(show).toContain("pointerEvents = \"none\"");
    expect(show).toContain("zIndex = \"2147483647\"");
    expect(show).toContain("helloovo · ");
    expect(show).toContain("textContent = LABEL");
    expect(buildClearOverlayExpression()).toContain(".remove()");
    const ctx = buildExtractPageContextExpression();
    expect(ctx).toContain('input[type="password"]');
    expect(ctx).not.toContain(".value");
  });

  it("arms/disarms the native CDP element picker", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const sendCdp: SendCdp = async (method, params) => {
      calls.push({ method, params });
      if (method === "DOM.describeNode") {
        return { node: { nodeName: "BUTTON", attributes: ["id", "signin"] } };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [1, 2, 11, 2, 11, 22, 1, 22] } };
      }
      if (method === "Accessibility.getPartialAXTree") {
        return { nodes: [{ role: { value: "button" }, name: { value: "Sign in" } }] };
      }
      if (method === "DOM.resolveNode") return { result: { objectId: "obj-1" } };
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { selector: "#signin", textSnippet: "Sign in" } } };
      }
      return {};
    };
    await startInspect(sendCdp);
    expect(calls.map((call) => call.method)).toEqual([
      "DOM.enable",
      "Overlay.enable",
      "Overlay.setInspectMode",
    ]);
    const picked = await inspectNodeToElement({
      sendCdp,
      backendNodeId: 42,
      tabId: "tab-1",
      eref: "@e1",
      url: "https://example.com",
      title: "Example",
    });
    expect(picked).toMatchObject({
      selector: "#signin",
      tagName: "button",
      label: "button · Sign in",
      rect: { x: 1, y: 2, width: 10, height: 20 },
    });
    calls.length = 0;
    await clearInspect(sendCdp);
    expect(calls.map((call) => call.method)).toEqual([
      "Overlay.setInspectMode",
      "Overlay.hideHighlight",
    ]);
  });
});
