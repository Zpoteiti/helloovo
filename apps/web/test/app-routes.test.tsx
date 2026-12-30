import type { PropsWithChildren } from "react";
import { renderToReadableStream } from "react-dom/server";
import { useParams } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import App from "../src/App";
import { I18nProvider } from "../src/lib/i18n";

const probe = vi.hoisted(() => ({ path: "/", chat: vi.fn(), workspace: vi.fn() }));

vi.mock("react-router", async (importOriginal) => {
  const router = await importOriginal<typeof import("react-router")>();
  return {
    ...router,
    BrowserRouter: ({ children }: PropsWithChildren) => (
      <router.MemoryRouter initialEntries={[probe.path]}>{children}</router.MemoryRouter>
    ),
  };
});

// Count module evaluation separately from rendering a matched route.
vi.mock("../src/pages/ChatPage", () => {
  probe.chat();
  return { ChatPage: () => <p>{useParams().conversationId}</p> };
});
vi.mock("../src/pages/WorkspacePage", () => {
  probe.workspace();
  return { WorkspacePage: () => <p>Workspace contents</p> };
});

async function render(path: string, signedIn = false) {
  probe.path = path;
  const client = new QueryClient();
  if (signedIn) client.setQueryData(["me"], { user: { id: "user-a" } });
  const stream = await renderToReadableStream(
    <QueryClientProvider client={client}>
      <I18nProvider>
        <App />
      </I18nProvider>
    </QueryClientProvider>,
  );
  await stream.allReady;
  return new Response(stream).text();
}

it("defers private pages until authentication and retains deep links and layout navigation", async () => {
  expect(await render("/auth")).toContain('type="email"');
  expect(await render("/auth?tab=signup")).toMatch(/autocomplete="new-password"/i);
  expect(await render("/privacy", true)).toContain("<article");
  expect(await render("/terms")).toContain("<article");
  expect(await render("/c/conv-42")).toMatch(/Loading…|加载中…/);
  expect(probe.chat).not.toHaveBeenCalled();
  expect(probe.workspace).not.toHaveBeenCalled();

  const chat = await render("/c/conv-42", true);
  expect(chat).toContain("<p>conv-42</p>");
  expect(chat).toContain('href="/workspace"');
  expect(await render("/workspace", true)).toContain("<p>Workspace contents</p>");
  const setup = await render("/setup", true);
  expect(setup).toContain("<h1");
  expect(setup).not.toContain('href="/workspace"');
  expect(await render("/unknown", true)).toContain("404");
  expect(probe.chat).toHaveBeenCalledOnce();
  expect(probe.workspace).toHaveBeenCalledOnce();
});
