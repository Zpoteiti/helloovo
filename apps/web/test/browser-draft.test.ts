import { expect, it, vi } from "vitest";
import { createBrowserDraft } from "../src/lib/browserDraft";

const page = { title: "Notes", url: "https://user:secret@example.org/path?token=xyz#fragment" };
type Bridge = Parameters<ReturnType<typeof createBrowserDraft>["subscribe"]>[0];

function connect() {
  const draft = createBrowserDraft();
  const open = vi.fn();
  const removeContext = vi.fn();
  const removePicked = vi.fn();
  const context = vi.fn<NonNullable<Bridge["onCoBrowserContext"]>>(() => removeContext);
  const picked = vi.fn<NonNullable<Bridge["onCoBrowserElementPicked"]>>(() => removePicked);
  const stop = draft.subscribe({ onCoBrowserContext: context, onCoBrowserElementPicked: picked }, open);
  return { draft, open, receive: context.mock.calls[0]![0], pick: picked.mock.calls[0]![0], stop, removeContext, removePicked };
}

it("inserts selections in the open composer and strips login parameters from the source", () => {
  const { draft, open, receive, pick, stop, removeContext, removePicked } = connect();
  const insert = vi.fn();
  draft.attach(insert);
  receive({ ...page, text: "selected text" });
  pick({ ...page, eref: "@e7", selector: "#ok", textSnippet: "OK" });
  expect(insert.mock.calls).toEqual([
    ["Notes\nhttps://example.org/path\nselected text"],
    ["Notes\nhttps://example.org/path\n@e7\n#ok\nOK"],
  ]);
  expect(open).not.toHaveBeenCalled();
  stop();
  expect(removeContext).toHaveBeenCalledOnce();
  expect(removePicked).toHaveBeenCalledOnce();
});

it("buffers until navigation completes and consumes the draft only once", () => {
  const { draft, open, receive } = connect();
  const old = vi.fn();
  draft.attach(old)();
  receive({ title: "", url: "file:///private", text: "excerpt" });
  expect(open).toHaveBeenCalledOnce();
  expect(old).not.toHaveBeenCalled();
  const insert = vi.fn();
  draft.attach(insert)();
  draft.attach(insert);
  expect(insert).toHaveBeenCalledExactlyOnceWith("excerpt");
});
