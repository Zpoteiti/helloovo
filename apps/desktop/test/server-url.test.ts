import { describe, expect, it } from "vitest";
import {
  extractDeepLinksFromArgv,
  looksLikeLookalikeHost,
  parseDeepLink,
  validateServerUrl,
} from "../src/main/server-url";
import {
  buildPairingConfirmHtml,
  buildServerAddressDialogHtml,
} from "../src/main/pairing";

describe("server URL validation (anti-phishing)", () => {
  it("accepts https and loopback http only; normalizes wss", () => {
    expect(validateServerUrl("https://helloovo.com")).toMatchObject({
      ok: true,
      normalizedUrl: "https://helloovo.com",
      host: "helloovo.com",
      isLoopback: false,
    });
    expect(validateServerUrl("https://dev.helloovo.com/")).toMatchObject({
      ok: true,
      normalizedUrl: "https://dev.helloovo.com",
    });
    expect(validateServerUrl("wss://openoctopus.apple.com/ws")).toMatchObject({
      ok: true,
      normalizedUrl: "https://openoctopus.apple.com/ws",
    });
    expect(validateServerUrl("http://127.0.0.1:8090")).toMatchObject({
      ok: true,
      normalizedUrl: "http://127.0.0.1:8090",
      host: "127.0.0.1:8090",
      isLoopback: true,
    });
    expect(validateServerUrl("http://localhost:8090/path/")).toMatchObject({
      ok: true,
      normalizedUrl: "http://localhost:8090/path",
      isLoopback: true,
    });
    expect(validateServerUrl("dev.helloovo.com")).toMatchObject({
      ok: true,
      normalizedUrl: "https://dev.helloovo.com",
      host: "dev.helloovo.com",
      isLoopback: false,
    });
    expect(validateServerUrl("localhost:8080")).toMatchObject({
      ok: true,
      normalizedUrl: "http://localhost:8080",
      host: "localhost:8080",
      isLoopback: true,
    });
    expect(validateServerUrl("127.0.0.1:8080")).toMatchObject({
      ok: true,
      normalizedUrl: "http://127.0.0.1:8080",
      host: "127.0.0.1:8080",
      isLoopback: true,
    });
  });

  it("rejects insecure, credentialed, and malformed URLs", () => {
    for (const bad of [
      "",
      "not a url",
      "http://helloovo.com",
      "ws://helloovo.com",
      "https://user:pass@helloovo.com",
      "https://helloovo.com?token=secret",
      "https://helloovo.com#frag",
      "ftp://helloovo.com",
      "javascript:alert(1)",
      "https://helloovo.com evil.com",
    ]) {
      expect(validateServerUrl(bad).ok, bad).toBe(false);
    }
  });

  it("flags lookalike hosts but allows real and self-hosted domains", () => {
    expect(looksLikeLookalikeHost("helloovo.com.evil.example")).toBe(true);
    expect(looksLikeLookalikeHost("helloovo-login.net")).toBe(true);
    expect(looksLikeLookalikeHost("helloovoo.com")).toBe(true);
    expect(looksLikeLookalikeHost("xn--hellovo-xyz.com")).toBe(true);
    expect(looksLikeLookalikeHost("helloovo.com")).toBe(false);
    expect(looksLikeLookalikeHost("dev.helloovo.com")).toBe(false);
    expect(looksLikeLookalikeHost("openoctopus.apple.com")).toBe(false);
    expect(looksLikeLookalikeHost("127.0.0.1:8090")).toBe(false);
  });
});

describe("helloovo:// deep links", () => {
  it("parses helloovo://pair?server=...&code=...", () => {
    const parsed = parseDeepLink(
      `helloovo://pair?server=${encodeURIComponent("https://helloovo.com")}&code=ABCD1234`,
    );
    expect(parsed).toEqual({
      ok: true,
      serverUrl: "https://helloovo.com",
      host: "helloovo.com",
      code: "ABCD1234",
      rawUrl: `helloovo://pair?server=${encodeURIComponent("https://helloovo.com")}&code=ABCD1234`,
    });
  });

  it("rejects other schemes, actions, duplicate params, and unsafe servers", () => {
    for (const bad of [
      "openoctopus://pair?server=https%3A%2F%2Fhelloovo.com&code=ABCD1234",
      "helloovo://unpair?server=https%3A%2F%2Fhelloovo.com&code=ABCD1234",
      "helloovo://pair?server=https%3A%2F%2Fhelloovo.com",
      "helloovo://pair?code=ABCD1234",
      "helloovo://pair?server=http%3A%2F%2Fevil.com&code=ABCD1234",
      "helloovo://pair?server=https%3A%2F%2Fhelloovo.com&code=bad!",
      "helloovo://pair?server=https%3A%2F%2Fhelloovo.com&server=https%3A%2F%2Fa.com&code=ABCD1234",
      "helloovo://pair?server=https%3A%2F%2Fuser%3Apass%40helloovo.com&code=ABCD1234",
      "not a url",
    ]) {
      expect(parseDeepLink(bad).ok, bad).toBe(false);
    }
  });

  it("extracts deep links from process argv", () => {
    const links = extractDeepLinksFromArgv([
      "/usr/bin/helloovo",
      "--flag",
      "helloovo://pair?server=https%3A%2F%2Fhelloovo.com&code=ABCD1234",
      "HELLOOVO://pair?server=https%3A%2F%2Fa.com&code=ZZZZ1111",
    ]);
    expect(links).toHaveLength(2);
  });
});

describe("pairing dialog HTML", () => {
  it("always shows an enlarged high-contrast FULL hostname", () => {
    const html = buildPairingConfirmHtml({
      serverUrl: "https://helloovo.com.evil.example",
      host: "helloovo.com.evil.example",
      code: "ABCD1234",
      isLoopback: false,
      mode: "deeplink",
    });
    expect(html).toContain("helloovo.com.evil.example");
    expect(html).toContain('id="full-host"');
    expect(html).toContain("font-size: 18px");
    expect(html).toContain("#fde68a");
    expect(html).toContain("looks like a lookalike");
    expect(html).toContain("helloovo:// deep link");
    expect(html).toContain("ABCD1234");

    const trustedHtml = buildPairingConfirmHtml({
      serverUrl: "https://dev.helloovo.com",
      host: "dev.helloovo.com",
      code: "WXYZ5678",
      isLoopback: false,
      mode: "manual",
    });
    expect(trustedHtml).toContain("#5eead4");
    expect(trustedHtml).not.toContain("looks like a lookalike");
  });

  it("escapes every interpolated value and blocks external scripts", () => {
    const html = buildPairingConfirmHtml({
      serverUrl: "https://helloovo.com",
      host: 'evil"><script>alert(1)</script>',
      code: "<img src=x onerror=alert(1)>",
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("default-src 'none'");
  });

  it("builds a server address dialog without pre-submitting or asking for pairing codes", () => {
    const html = buildServerAddressDialogHtml({
      defaultServerUrl: "https://helloovo.com",
      error: "invalid_server_url",
    });
    expect(html).toContain('id="server"');
    expect(html).not.toContain('id="code"');
    expect(html).toContain("invalid_server_url");
    expect(html).toContain("https://helloovo-dialog.invalid/submit");
  });
});
