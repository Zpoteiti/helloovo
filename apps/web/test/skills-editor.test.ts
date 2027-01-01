import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/lib/api";
import { en } from "../src/lib/i18n-en";
import { zh } from "../src/lib/i18n-zh";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("web skill API concurrency and Unicode IDs", () => {
  it("reads ETag header on getSkillDetail and sends If-Match with encodeURIComponent on updateSkill", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: "每周报告", name: "每周报告", description: "a\nb", body: "# body\n", enabled: true }),
          { status: 200, headers: { "content-type": "application/json", etag: '"etag-1"' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: "每周报告", name: "每周报告", enabled: false }),
          { status: 200, headers: { "content-type": "application/json", etag: '"etag-2"' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: "precondition_failed", message: "Changed" } }),
          { status: 412, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const detail = await api.getSkillDetail("每周报告");
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `/api/skills/${encodeURIComponent("每周报告")}`,
      expect.objectContaining({ method: "GET" }),
    );
    expect(detail.etag).toBe("etag-1");

    const updated = await api.updateSkill("每周报告", { enabled: false }, detail.etag);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      `/api/skills/${encodeURIComponent("每周报告")}`,
      expect.objectContaining({
        method: "PATCH",
        headers: expect.objectContaining({ "If-Match": '"etag-1"' }),
      }),
    );
    expect(updated.etag).toBe("etag-2");

    await expect(api.updateSkill("每周报告", { enabled: true }, "etag-1")).rejects.toMatchObject({
      status: 412,
      code: "precondition_failed",
    } satisfies Partial<ApiError>);
  });

  it("maintains strict EN/ZH i18n parity for skill editor keys", () => {
    const keys = [
      "mcp.skillEnabled",
      "mcp.skillDisabled",
      "mcp.skillChanged",
      "mcp.skillReloadLatest",
      "mcp.skillFrontmatterInvalid",
    ] as const;
    for (const key of keys) {
      expect(en[key]).toBeTruthy();
      expect(zh[key]).toBeTruthy();
    }
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  });
});
