import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_VIDEO_ADAPTERS,
  MEDIA_GEN_TOOL_NAMES,
  MEDIA_MAX_IMAGE_OUTPUT_BYTES,
  buildOpenAiImageEndpointUrl,
  createMediaGenSelfTools,
  detectImageMimeAndExt,
  detectVideoMimeAndExt,
  executeGenerateImage,
  executeGenerateVideo,
  mapAspectRatioToOpenAiSize,
  readResponseBytesWithLimit,
  sanitizeMediaRelativePath,
  sanitizeUpstreamError,
  splitCredentialModelSpec,
  type MediaCredentialRow,
  type MediaGenDeps,
  type VideoProviderAdapter,
} from "../src/agent/media-gen.js";
import { SYSTEM_FREE_CREDENTIAL_ID } from "../src/models/system-free.js";

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const VALID_WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP"),
]);
const VALID_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from("ftypisom"),
]);
const VALID_WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]);

function makeCredential(overrides: Partial<MediaCredentialRow> = {}): MediaCredentialRow {
  return {
    id: "cred-openai-1",
    userId: "user-1",
    orgId: null,
    label: "OpenAI",
    provider: "openai",
    baseUrl: null,
    encryptedApiKey: "enc-key",
    capability: "chat",
    modelIdsJson: ["gpt-4.1-mini"],
    createdByUserId: "user-1",
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeDeps(overrides: Partial<MediaGenDeps> = {}) {
  const files = new Map<string, { data: Buffer; contentType?: string }>();
  const storage = {
    read: vi.fn(async (key: string) => files.get(key)?.data ?? null),
    write: vi.fn(async (key: string, data: Uint8Array | Buffer | string, contentType?: string) => {
      files.set(key, {
        data: Buffer.isBuffer(data) ? data : Buffer.from(data),
        contentType,
      });
    }),
    list: vi.fn(async () =>
      [...files.entries()].map(([key, entry]) => ({ key, size: entry.data.byteLength })),
    ),
  };
  const deps: MediaGenDeps = {
    userId: "user-1",
    workspacePrefix: "users/user-1/ws",
    storage,
    listCredentials: vi.fn(async () => [makeCredential()]),
    canAccessCredential: vi.fn(async () => true),
    decryptApiKey: vi.fn(() => "sk-test-secret-1234567890"),
    assertQuota: vi.fn(async ({ newBytes }) => newBytes),
    ...overrides,
  };
  return { deps, files, storage };
}

describe("wave3b media-gen helpers", () => {
  it("validates workspace-relative media paths and rejects traversal / invalid extensions", () => {
    expect(sanitizeMediaRelativePath("/workspace/assets/cat.png", ["png", "jpg"])).toBe(
      "assets/cat.png",
    );
    expect(sanitizeMediaRelativePath("out/demo.MP4", ["mp4", "webm"])).toBe("out/demo.MP4");
    expect(() => sanitizeMediaRelativePath("../secret.png", ["png"])).toThrow();
    expect(() => sanitizeMediaRelativePath("/etc/passwd.png", ["png"])).toThrow();
    expect(() => sanitizeMediaRelativePath("out/script.sh", ["png", "jpg"])).toThrow();
  });

  it("detects PNG/JPEG/WebP/MP4/WebM magic bytes and maps OpenAI sizes & URLs", () => {
    expect(detectImageMimeAndExt(VALID_PNG)).toEqual({ mime: "image/png", ext: "png" });
    expect(detectImageMimeAndExt(VALID_JPEG)).toEqual({ mime: "image/jpeg", ext: "jpg" });
    expect(detectImageMimeAndExt(VALID_WEBP)).toEqual({ mime: "image/webp", ext: "webp" });
    expect(detectImageMimeAndExt(Buffer.from("not an image"))).toBeNull();
    expect(detectVideoMimeAndExt(VALID_MP4)).toEqual({ mime: "video/mp4", ext: "mp4" });
    expect(detectVideoMimeAndExt(VALID_WEBM)).toEqual({ mime: "video/webm", ext: "webm" });
    expect(detectVideoMimeAndExt(VALID_PNG)).toBeNull();

    expect(mapAspectRatioToOpenAiSize("16:9", "gpt-image-1")).toBe("1536x1024");
    expect(mapAspectRatioToOpenAiSize("9:16", "dall-e-3")).toBe("1024x1792");
    expect(mapAspectRatioToOpenAiSize("16:9", "dall-e-2")).toBe("1024x1024");

    expect(buildOpenAiImageEndpointUrl(null, "generations")).toBe(
      "https://api.openai.com/v1/images/generations",
    );
    expect(buildOpenAiImageEndpointUrl("https://proxy.example/v1/", "edits")).toBe(
      "https://proxy.example/v1/images/edits",
    );
    expect(
      splitCredentialModelSpec("cred-1:flux-pro", undefined, new Set(["cred-1"])),
    ).toEqual({ credentialId: "cred-1", modelId: "flux-pro" });
    expect(
      splitCredentialModelSpec("vendor/model:free", undefined, new Set(["cred-1"])),
    ).toEqual({ credentialId: undefined, modelId: "vendor/model:free" });
  });

  it("redacts API keys, Bearer tokens, and base64 blobs from upstream errors", () => {
    const hugeB64 = "A".repeat(200);
    const sanitized = sanitizeUpstreamError(
      401,
      `Bad Authorization: Bearer secretToken123 sk-abcdef1234567890 blob=${hugeB64}`,
    );
    expect(sanitized).toContain("HTTP 401");
    expect(sanitized).not.toContain("secretToken123");
    expect(sanitized).not.toContain("sk-abcdef1234567890");
    expect(sanitized).not.toContain(hugeB64);
    expect(sanitized).toContain("[redacted]");
    expect(sanitized).toContain("[redacted-key]");
    expect(sanitized).toContain("[redacted-blob]");
  });

  it("enforces streaming download byte limit in readResponseBytesWithLimit", async () => {
    const bigRes = new Response(Buffer.alloc(2048, 1), {
      headers: { "content-length": "2048" },
    });
    await expect(readResponseBytesWithLimit(bigRes, 1024, "test")).rejects.toThrow(
      /exceeds maximum/,
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600));
        controller.enqueue(new Uint8Array(600));
        controller.close();
      },
    });
    await expect(readResponseBytesWithLimit(new Response(stream), 1000, "stream")).rejects.toThrow(
      /exceeds maximum/,
    );
  });
});

describe("wave3b executeGenerateImage", () => {
  it("returns provider_not_configured when no image-capable credential exists (skipping system:ovo-free)", async () => {
    const { deps } = makeDeps({
      listCredentials: vi.fn(async () => [
        makeCredential({
          id: SYSTEM_FREE_CREDENTIAL_ID,
          userId: null,
          provider: "openai_compatible",
          baseUrl: "https://free.example/v1",
        }),
      ]),
    });
    const res = await executeGenerateImage({ prompt: "A lighthouse" }, deps);
    expect(res).toMatchObject({
      ok: false,
      error: { code: "provider_not_configured" },
    });
  });

  it("rejects non-OpenAI providers with unsupported_media_provider", async () => {
    const { deps } = makeDeps({
      listCredentials: vi.fn(async () => [makeCredential({ provider: "anthropic" })]),
    });
    const res = await executeGenerateImage({ prompt: "A forest" }, deps);
    expect(res).toMatchObject({
      ok: false,
      error: { code: "unsupported_media_provider" },
    });
  });

  it("calls OpenAI /images/generations, checks quota, validates magic bytes, and writes output", async () => {
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.openai.com/v1/images/generations");
      const parsed = JSON.parse(String(init?.body));
      expect(parsed).toMatchObject({
        model: "gpt-image-1",
        prompt: "Minimalist robot mascot",
        size: "1536x1024",
        n: 1,
      });
      expect(parsed.response_format).toBeUndefined();
      return new Response(
        JSON.stringify({
          data: [{ b64_json: VALID_PNG.toString("base64"), revised_prompt: "Clean mascot" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const { deps, files } = makeDeps({ fetchFn: fetchFn as never });
    const res = await executeGenerateImage(
      {
        prompt: "Minimalist robot mascot",
        aspect_ratio: "16:9",
        model: "",
        output_path: "images/mascot.png",
      },
      deps,
    );
    expect(res).toMatchObject({
      ok: true,
      path: "/workspace/images/mascot.png",
      relativePath: "images/mascot.png",
      mime: "image/png",
      sizeBytes: VALID_PNG.byteLength,
      provider: "openai",
      model: "gpt-image-1",
      revisedPrompt: "Clean mascot",
    });
    expect(deps.assertQuota).toHaveBeenCalledTimes(1);
    expect(files.get("users/user-1/ws/images/mascot.png")?.data.equals(VALID_PNG)).toBe(true);
  });

  it("calls OpenAI /images/edits with multipart FormData for reference_paths and rejects oversized outputs", async () => {
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.openai.com/v1/images/edits");
      expect(init?.body).toBeInstanceOf(FormData);
      const form = init?.body as FormData;
      expect(form.get("prompt")).toBe("Add sunglasses");
      expect(form.get("image")).toBeTruthy();
      return new Response(
        JSON.stringify({ data: [{ b64_json: VALID_JPEG.toString("base64") }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const { deps, files } = makeDeps({ fetchFn: fetchFn as never });
    files.set("users/user-1/ws/refs/dog.png", { data: VALID_PNG, contentType: "image/png" });

    const editRes = await executeGenerateImage(
      { prompt: "Add sunglasses", reference_paths: ["refs/dog.png"] },
      deps,
    );
    expect(editRes).toMatchObject({
      ok: true,
      mime: "image/jpeg",
      provider: "openai",
    });
    if (editRes.ok && "relativePath" in editRes) {
      expect(editRes.relativePath).toMatch(/^\.generated\/.+\.jpg$/);
    }

    // Oversized base64 rejected before writing.
    const hugeB64 = Buffer.alloc(MEDIA_MAX_IMAGE_OUTPUT_BYTES + 16, 0).toString("base64");
    const bigFetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ b64_json: hugeB64 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const { deps: bigDeps } = makeDeps({ fetchFn: bigFetch as never });
    const bigRes = await executeGenerateImage({ prompt: "Too big" }, bigDeps);
    expect(bigRes).toMatchObject({ ok: false, error: { code: "media_too_large" } });
  });

  it("redacts secrets in upstream HTTP error responses and rejects invalid output bytes", async () => {
    const errFetch = vi.fn(async () =>
      new Response("Unauthorized sk-leak1234567890", { status: 401 }),
    );
    const { deps: errDeps } = makeDeps({ fetchFn: errFetch as never });
    const errRes = await executeGenerateImage({ prompt: "Test" }, errDeps);
    expect(errRes).toMatchObject({ ok: false, error: { code: "image_api_error" } });
    if (!errRes.ok) {
      expect(errRes.error.message).not.toContain("sk-leak1234567890");
    }

    const badBytesFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ data: [{ b64_json: Buffer.from("<html>oops</html>").toString("base64") }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const { deps: badDeps } = makeDeps({ fetchFn: badBytesFetch as never });
    const badRes = await executeGenerateImage({ prompt: "Bad" }, badDeps);
    expect(badRes).toMatchObject({ ok: false, error: { code: "invalid_media_output" } });
  });
});

describe("wave3b executeGenerateVideo & self-tool factory", () => {
  it("never fakes success when no video adapter or credential is configured", async () => {
    expect(DEFAULT_VIDEO_ADAPTERS).toHaveLength(0);

    const { deps: noCredDeps } = makeDeps({ listCredentials: vi.fn(async () => []) });
    await expect(
      executeGenerateVideo({ prompt: "Ocean waves" }, noCredDeps),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "provider_not_configured" },
    });

    const { deps: noAdapterDeps } = makeDeps();
    await expect(
      executeGenerateVideo({ prompt: "Ocean waves", duration_seconds: 5 }, noAdapterDeps),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "unsupported_media_provider" },
    });
  });

  it("supports pluggable VideoProviderAdapter with start_image validation and magic-byte checks", async () => {
    const adapter: VideoProviderAdapter = {
      id: "mock-video",
      supports: (cred) => cred.provider === "openai",
      generate: vi.fn(async (req) => {
        expect(req.startImage?.mime).toBe("image/png");
        expect(req.durationSeconds).toBe(6);
        expect(req.aspectRatio).toBe("16:9");
        return { bytes: VALID_MP4, durationSeconds: 6 };
      }),
    };
    const { deps, files } = makeDeps({ videoAdapters: [adapter] });
    files.set("users/user-1/ws/refs/frame.png", { data: VALID_PNG, contentType: "image/png" });

    const okRes = await executeGenerateVideo(
      {
        prompt: "Camera pans right",
        model: "sora-test",
        duration_seconds: 6,
        aspect_ratio: "16:9",
        start_image_path: "refs/frame.png",
        output_path: "videos/shot.mp4",
      },
      deps,
    );
    expect(okRes).toMatchObject({
      ok: true,
      path: "/workspace/videos/shot.mp4",
      mime: "video/mp4",
      sizeBytes: VALID_MP4.byteLength,
      durationSeconds: 6,
    });
    expect(files.get("users/user-1/ws/videos/shot.mp4")?.data.equals(VALID_MP4)).toBe(true);

    // Invalid output bytes rejected.
    const badAdapter: VideoProviderAdapter = {
      id: "bad-video",
      supports: () => true,
      generate: vi.fn(async () => ({ bytes: Buffer.from("not a video") })),
    };
    const { deps: badDeps } = makeDeps({ videoAdapters: [badAdapter] });
    await expect(
      executeGenerateVideo({ prompt: "Bad video" }, badDeps),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "invalid_media_output" },
    });

    // Self-tool factory exports generate_image + generate_video cleanly.
    const specs = createMediaGenSelfTools(async () => deps);
    expect(specs.map((s) => s.name)).toEqual([...MEDIA_GEN_TOOL_NAMES]);
  });

  it("rejects background: true explicitly when background context is unavailable", async () => {
    const { deps } = makeDeps();
    const res = await executeGenerateImage({ prompt: "Async test", background: true }, deps);
    expect(res).toMatchObject({
      ok: false,
      error: { code: "background_unavailable" },
    });
  });
});
