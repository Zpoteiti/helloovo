import { describe, expect, it } from "vitest";
import {
  DIALOG_CONNECT_URL,
  DIALOG_RETRY_URL,
  buildOfflineConnectDataUrl,
  buildOfflineConnectHtml,
  buildServerAddressDialogHtml,
} from "../src/main/pairing";

describe("offline connect screen", () => {
  it("renders quick-pick server presets without exposing a pairing code input", () => {
    const html = buildOfflineConnectHtml({ serverUrl: "https://app.helloovo.com" });
    expect(html).toContain("https://app.helloovo.com");
    expect(html).toContain("https://dev.helloovo.com");
    expect(html).toContain("http://127.0.0.1:8080");
    expect(html).not.toContain('id="code"');
    expect(html).not.toContain("One-time pairing code");
    expect(html).toContain(DIALOG_CONNECT_URL);
    expect(html).not.toContain('id="retry"');
  });

  it("shows escaped error banner and Retry button when server is unreachable", () => {
    const html = buildOfflineConnectHtml({
      serverUrl: "https://intranet.example.com",
      error: 'ERR_NAME_NOT_RESOLVED <script>alert(1)</script>',
    });
    expect(html).toContain("Cannot reach helloovo server");
    expect(html).toContain("ERR_NAME_NOT_RESOLVED &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain('id="retry"');
    expect(html).toContain(DIALOG_RETRY_URL);
  });

  it("encodes safely as a self-contained data URL", () => {
    const url = buildOfflineConnectDataUrl({ serverUrl: "https://dev.helloovo.com" });
    expect(url.startsWith("data:text/html;charset=utf-8,")).toBe(true);
  });

  it("builds a server-address-only dialog without pairing code fields and with keyboard shortcuts", () => {
    const serverHtml = buildServerAddressDialogHtml({ defaultServerUrl: "https://dev.helloovo.com" });
    expect(serverHtml).toContain("Change server address");
    expect(serverHtml).toContain("https://dev.helloovo.com");
    expect(serverHtml).not.toContain('id="code"');
    expect(serverHtml).toContain('event.key === "Enter"');
    expect(serverHtml).toContain('event.key === "Escape"');
  });
});
