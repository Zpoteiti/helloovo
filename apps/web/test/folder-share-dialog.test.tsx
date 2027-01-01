import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../src/lib/i18n";
import { enApp } from "../src/lib/i18n-en-app";
import { zhApp } from "../src/lib/i18n-zh-app";
import type { ResourceShareEntry } from "../src/lib/types";

const mocks = vi.hoisted(() => ({
  getFolder: vi.fn(),
  realGetFolder: undefined as ((id: string, path: string) => Promise<unknown>) | undefined,
  ensureFolder: vi.fn(),
  getResourceShares: vi.fn(),
  putResourceShares: vi.fn(),
  getShareTargets: vi.fn(),
  capturedFolderQueryFn: undefined as (() => Promise<unknown>) | undefined,
  capturedSharesEnabled: [] as Array<{ key: unknown; enabled: boolean | undefined }>,
}));

vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useQuery: (options: Parameters<typeof actual.useQuery>[0]) => {
      if (Array.isArray(options.queryKey) && options.queryKey[0] === "folderId") {
        mocks.capturedFolderQueryFn = options.queryFn as () => Promise<unknown>;
      }
      if (Array.isArray(options.queryKey) && options.queryKey[0] === "shares") {
        mocks.capturedSharesEnabled.push({ key: options.queryKey, enabled: options.enabled as boolean | undefined });
      }
      return actual.useQuery(options);
    },
  };
});

vi.mock("../src/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/api")>();
  mocks.realGetFolder = actual.api.getFolder;
  return {
    ...actual,
    api: {
      ...actual.api,
      getFolder: mocks.getFolder,
      ensureFolder: mocks.ensureFolder,
      getResourceShares: mocks.getResourceShares,
      putResourceShares: mocks.putResourceShares,
      getShareTargets: mocks.getShareTargets,
    },
  };
});

vi.mock("../src/components/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/ui")>();
  return {
    ...actual,
    Modal: ({ open, title, description, children, footer }: {
      open: boolean; title?: string; description?: string; children?: ReactNode; footer?: ReactNode;
    }) => open ? <div role="dialog"><h2>{title}</h2><p>{description}</p>{children}<footer>{footer}</footer></div> : null,
  };
});

import { saveResourceShares } from "../src/components/ResourceShareDialog";
import { FileDialog } from "../src/components/workspace/FileDialog";

async function renderDialog(client: QueryClient, path = "Docs") {
  const stream = await renderToReadableStream(
    <QueryClientProvider client={client}>
      <I18nProvider>
        <FileDialog
          action={{
            type: "share",
            place: { id: "ws-1", name: "My files", ownerUserId: "u-alice", isDefault: true },
            item: { name: path, path, type: "folder" },
            path: "",
          }}
          onClose={() => undefined}
          onSaved={() => undefined}
        />
      </I18nProvider>
    </QueryClientProvider>,
  );
  await stream.allReady;
  return new Response(stream).text();
}

const sampleGrant: ResourceShareEntry = {
  targetType: "org",
  targetId: "org-1",
  role: "viewer",
  targetLabel: "Team Alpha",
};

describe("folder share dialog read-only open and safe save", () => {
  beforeEach(() => {
    mocks.getFolder.mockReset();
    mocks.ensureFolder.mockReset();
    mocks.getResourceShares.mockReset();
    mocks.putResourceShares.mockReset();
    mocks.getShareTargets.mockReset();
    mocks.capturedFolderQueryFn = undefined;
    mocks.capturedSharesEnabled = [];
  });

  it("uses read-only getFolder on open, disables shares lookup and Save when no identity exists", async () => {
    mocks.getFolder.mockResolvedValueOnce(null);
    const client = new QueryClient();
    client.setQueryData(["folderId", "ws-1", "Docs"], null);
    client.setQueryData(["shareTargets"], { orgs: [{ id: "org-1", name: "Team Alpha" }], groups: [], users: [] });

    const html = await renderDialog(client);
    expect(mocks.capturedFolderQueryFn).toBeDefined();
    expect(await mocks.capturedFolderQueryFn!()).toBeNull();
    expect(mocks.getFolder).toHaveBeenCalledWith("ws-1", "Docs");
    expect(mocks.ensureFolder).not.toHaveBeenCalled();
    expect(mocks.getResourceShares).not.toHaveBeenCalled();
    expect(mocks.putResourceShares).not.toHaveBeenCalled();
    expect(mocks.capturedSharesEnabled).toEqual([{ key: ["shares", "folder", ""], enabled: false }]);
    expect(html).toMatch(/Private — not shared with anyone yet|仅自己可见（暂未共享）/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*(?:Save|保存)<\/button>/);
  });

  it("loads existing folder grants without calling ensureFolder and keeps Save and edit controls enabled", async () => {
    const existing = { id: "fld_1", workspaceId: "ws-1", path: "Docs", name: "Docs" };
    mocks.getFolder.mockResolvedValueOnce(existing);
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(["folderId", "ws-1", "Docs"], existing);
    client.setQueryData(["shares", "folder", "fld_1"], [sampleGrant]);
    client.setQueryData(["shareTargets"], { orgs: [{ id: "org-1", name: "Team Alpha" }], groups: [], users: [] });

    const html = await renderDialog(client);
    expect(await mocks.capturedFolderQueryFn!()).toEqual(existing);
    expect(mocks.ensureFolder).not.toHaveBeenCalled();
    expect(mocks.capturedSharesEnabled).toEqual([{ key: ["shares", "folder", "fld_1"], enabled: true }]);
    expect(html).toContain("Team Alpha");
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*(?:Save|保存)<\/button>/);
    expect(html).not.toMatch(/title="(?:Revoke|撤销共享)"[^>]*disabled=""|disabled=""[^>]*title="(?:Revoke|撤销共享)"/);
  });

  it("api.getFolder issues a read-only GET with encoded params and returns optional FolderInfo", async () => {
    const folder = { id: "fld_1", workspaceId: "ws/1", path: "Docs/草图 v2", name: "草图 v2" };
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ folder: null }), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ folder }), { status: 200, headers: { "content-type": "application/json" } }));
    try {
      expect(await mocks.realGetFolder!("ws/1", "Docs/草图 v2")).toBeNull();
      expect(await mocks.realGetFolder!("ws/1", "Docs/草图 v2")).toEqual(folder);
      expect(fetchSpy).toHaveBeenCalledWith(
        `/api/workspaces/${encodeURIComponent("ws/1")}/folders?path=${encodeURIComponent("Docs/草图 v2")}`,
        expect.not.objectContaining({ method: "POST" }),
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("saveResourceShares skips ensureFolder and putShares for empty new drafts or missing resolver", async () => {
    const ensureResourceId = vi.fn(async () => "fld_new");
    const getShares = vi.fn(async () => []);
    const putShares = vi.fn(async () => ({ ok: true, shares: [] }));

    expect(await saveResourceShares({
      resourceType: "folder", resourceId: "", ensureResourceId, draft: [], getShares, putShares,
    })).toEqual({ status: "noop" });
    expect(await saveResourceShares({
      resourceType: "folder", resourceId: "", draft: [sampleGrant], getShares, putShares,
    })).toEqual({ status: "noop" });
    expect(ensureResourceId).not.toHaveBeenCalled();
    expect(getShares).not.toHaveBeenCalled();
    expect(putShares).not.toHaveBeenCalled();
  });

  it("saveResourceShares aborts without overwriting when concurrent grants appear on ensure", async () => {
    const concurrent: ResourceShareEntry = { targetType: "user", targetId: "u-bob", role: "editor", targetLabel: "Bob" };
    const ensureResourceId = vi.fn(async () => "fld_race");
    const getShares = vi.fn(async () => [concurrent]);
    const putShares = vi.fn(async () => ({ ok: true, shares: [sampleGrant] }));

    expect(await saveResourceShares({
      resourceType: "folder", resourceId: "", ensureResourceId, draft: [sampleGrant], getShares, putShares,
    })).toEqual({ status: "conflict", id: "fld_race", shares: [concurrent] });
    expect(ensureResourceId).toHaveBeenCalledOnce();
    expect(getShares).toHaveBeenCalledWith("folder", "fld_race");
    expect(putShares).not.toHaveBeenCalled();
  });

  it("saveResourceShares ensures once and persists new nonempty grants only when no prior shares exist", async () => {
    const ensureResourceId = vi.fn(async () => "fld_new");
    const getShares = vi.fn(async () => []);
    const putShares = vi.fn(async () => ({ ok: true, shares: [sampleGrant] }));

    expect(await saveResourceShares({
      resourceType: "folder", resourceId: "", ensureResourceId, draft: [sampleGrant], getShares, putShares,
    })).toEqual({ status: "saved", id: "fld_new", shares: [sampleGrant] });
    expect(ensureResourceId).toHaveBeenCalledOnce();
    expect(getShares).toHaveBeenCalledWith("folder", "fld_new");
    expect(putShares).toHaveBeenCalledWith("folder", "fld_new", [{ targetType: "org", targetId: "org-1", role: "viewer" }]);
  });

  it("saveResourceShares propagates getShares failures without calling putShares", async () => {
    const ensureResourceId = vi.fn(async () => "fld_err");
    const getShares = vi.fn(async () => { throw new Error("network down"); });
    const putShares = vi.fn(async () => ({ ok: true, shares: [] }));

    await expect(saveResourceShares({
      resourceType: "folder", resourceId: "", ensureResourceId, draft: [sampleGrant], getShares, putShares,
    })).rejects.toThrow("network down");
    expect(putShares).not.toHaveBeenCalled();
  });

  it("saveResourceShares allows clearing all grants on an existing folder identity", async () => {
    const ensureResourceId = vi.fn(async () => "fld_unused");
    const getShares = vi.fn(async () => []);
    const putShares = vi.fn(async () => ({ ok: true, shares: [] }));

    expect(await saveResourceShares({
      resourceType: "folder", resourceId: "fld_existing", ensureResourceId, draft: [], getShares, putShares,
    })).toEqual({ status: "saved", id: "fld_existing", shares: [] });
    expect(ensureResourceId).not.toHaveBeenCalled();
    expect(getShares).not.toHaveBeenCalled();
    expect(putShares).toHaveBeenCalledWith("folder", "fld_existing", []);
  });

  it("maintains EN/ZH parity for the share conflict message", () => {
    expect(enApp["computer.shareConflict"].length).toBeGreaterThan(0);
    expect(zhApp["computer.shareConflict"].length).toBeGreaterThan(0);
  });
});
