import { describe, expect, it } from "vitest";
import {
  assertSafeHttpsCredentialUrl,
  assertSafeOutboundUrl,
  createPinnedLookup,
  isPublicUnicastAddress,
  SsrfBlockedError,
} from "../src/lib/safe-fetch.js";

function runLookup(
  lookup: ReturnType<typeof createPinnedLookup>,
  hostname: string,
  options: { all?: boolean; family?: number },
): Promise<{ err: NodeJS.ErrnoException | null; address: unknown; family?: number }> {
  return new Promise((resolve) => {
    lookup(hostname, options, (err, address, family) => {
      resolve({ err, address, family });
    });
  });
}

describe("safe-fetch / pinned-IP SSRF guard", () => {
  it.each([
    "127.0.0.1",
    "::1",
    "::ffff:127.0.0.1",
    "169.254.169.254",
    "::ffff:169.254.169.254",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.10",
    "100.64.0.1",
    "0.0.0.0",
    "fe80::1",
    "fc00::1",
  ])("blocks non-public address %s", (address) => {
    expect(isPublicUnicastAddress(address)).toBe(false);
    expect(() => assertSafeOutboundUrl(`http://${address.includes(":") ? `[${address}]` : address}/`)).toThrow(
      SsrfBlockedError,
    );
  });

  it("allows public unicast IPs and public hostnames", () => {
    expect(isPublicUnicastAddress("93.184.216.34")).toBe(true);
    expect(isPublicUnicastAddress("::ffff:93.184.216.34")).toBe(true);
    expect(isPublicUnicastAddress("8.8.8.8")).toBe(true);
    expect(() => assertSafeOutboundUrl("https://example.com/path")).not.toThrow();
    expect(() => assertSafeOutboundUrl("http://93.184.216.34/")).not.toThrow();
  });

  it("blocks localhost, credentials and non-http protocols", () => {
    expect(() => assertSafeOutboundUrl("http://localhost:8080")).toThrow(SsrfBlockedError);
    expect(() => assertSafeOutboundUrl("http://localhost.:8080")).toThrow(SsrfBlockedError);
    expect(() => assertSafeOutboundUrl("http://user:pass@example.com")).toThrow(SsrfBlockedError);
    expect(() => assertSafeOutboundUrl("file:///etc/passwd")).toThrow(SsrfBlockedError);
  });

  it("respects undici lookup single-IP vs all:true contract", async () => {
    const lookup = createPinnedLookup({
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    const single = await runLookup(lookup, "public.example", { all: false });
    expect(single.err).toBeNull();
    expect(single.address).toBe("93.184.216.34");
    expect(single.family).toBe(4);

    const all = await runLookup(lookup, "public.example", { all: true });
    expect(all.err).toBeNull();
    expect(Array.isArray(all.address)).toBe(true);
    expect(all.address).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(all.family).toBeUndefined();
  });

  it("rejects DNS resolutions into private/loopback ranges", async () => {
    const lookup = createPinnedLookup({
      resolver: async () => [{ address: "::ffff:127.0.0.1", family: 6 }],
    });
    const single = await runLookup(lookup, "rebind.example", { all: false });
    expect(single.err).toBeInstanceOf(Error);
    expect((single.err as NodeJS.ErrnoException).code).toBe("ssrf_blocked");

    const all = await runLookup(lookup, "rebind.example", { all: true });
    expect(all.err).toBeInstanceOf(Error);
    expect(all.address).toEqual([]);
  });

  it("filters by requested family and fails when none remain", async () => {
    const lookup = createPinnedLookup({
      resolver: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
      ],
    });
    const v6 = await runLookup(lookup, "dual.example", { all: false, family: 6 });
    expect(v6.err).toBeNull();
    expect(v6.family).toBe(6);
    expect(v6.address).toBe("2606:2800:220:1:248:1893:25c8:1946");
  });

  it("enforces HTTPS and DNS-level SSRF checks in assertSafeHttpsCredentialUrl", async () => {
    await expect(
      assertSafeHttpsCredentialUrl("http://api.example.com/v1", {
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
    ).rejects.toThrow(SsrfBlockedError);
    await expect(
      assertSafeHttpsCredentialUrl("https://evil.example.com/v1", {
        resolver: async () => [{ address: "169.254.169.254", family: 4 }],
      }),
    ).rejects.toThrow(SsrfBlockedError);
    await expect(
      assertSafeHttpsCredentialUrl("https://private.example.com/v1", {
        resolver: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.5", family: 4 },
        ],
      }),
    ).rejects.toThrow(SsrfBlockedError);
    const ok = await assertSafeHttpsCredentialUrl("https://api.example.com/v1", {
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(ok.href).toBe("https://api.example.com/v1");
    const httpPublic = await assertSafeHttpsCredentialUrl("http://api.example.com/v1", {
      requireHttps: false,
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(httpPublic.protocol).toBe("http:");
  });
});
