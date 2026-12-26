import { describe, expect, it } from "vitest";
import {
  DIALOG_CONNECT_URL,
  DIALOG_RETRY_URL,
  buildManualPairDialogHtml,
  buildOfflineConnectDataUrl,
  buildOfflineConnectHtml,
  buildServerAddressDialogHtml,
} from "../src/main/pairing";

describe("offline connect screen", () => {
  it("renders quick-pick server presets and optional pairing input", () => {
    const html = buildOfflineConnectHtml({ serverUrl: "https://app.helloovo.com" });
    expect(html).toContain("https://app.helloovo.com");
    expect(html).toContain("https://dev.helloovo.com");
    expect(html).toContain("http://127.0.0.1:8080");
    expect(html).toContain("One-time pairing code");
    expect(html).toContain(DIALOG_CONNECT_URL);
    expect(html).not.toContain('id="retry"');
  });

  it("shows escaped error banner and Retry button when server is unreachable", () => {
    const html = buildOfflineConnectHtml({
      serverUrl: "https://intranet.example.com",
      error: 'ERR_NAME_NOT_RESOLVED <script>alert(1)</script>',
      pairingCode: "PAIR1234",
    });
    expect(html).toContain("Cannot reach helloovo server");
    expect(html).toContain("ERR_NAME_NOT_RESOLVED &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain('id="retry"');
    expect(html).toContain(DIALOG_RETRY_URL);
    expect(html).toContain("PAIR1234");
  });

  it("encodes safely as a self-contained data URL", () => {
    const url = buildOfflineConnectDataUrl({ serverUrl: "https://dev.helloovo.com" });
    expect(url.startsWith("data:text/html;charset=utf-8,")).toBe(true);
  });

  it("separates server address dialog from manual pairing dialog", () => {
    const serverHtml = buildServerAddressDialogHtml({ defaultServerUrl: "https://dev.helloovo.com" });
    expect(serverHtml).toContain("Change server address");
    expect(serverHtml).toContain("https://dev.helloovo.com");
    expect(serverHtml).not.toContain('id="code"');

    const pairHtml = buildManualPairDialogHtml({ defaultServerUrl: "https://dev.helloovo.com" });
    expect(pairHtml).toContain("Pair manually");
    expect(pairHtml).toContain('id="code"');
    expect(pairHtml).not.toContain("(optional)");
  });
});
