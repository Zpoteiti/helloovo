import { createContext, useEffect, useState } from "react";

type BrowserContext = {
  title: string;
  url: string;
  text?: string;
  eref?: string;
  label?: string;
  selector?: string;
  textSnippet?: string | null;
};
type Subscribe = (listener: (payload: BrowserContext) => void) => () => void;
type BrowserBridge = { onCoBrowserContext?: Subscribe; onCoBrowserElementPicked?: Subscribe };
type Insert = (text: string) => void;

// Keep the draft in the signed-in layout, never in navigation state or storage.
export function createBrowserDraft() {
  let insert: Insert | undefined;
  let pending: string[] = [];
  return {
    attach(listener: Insert) {
      insert = listener;
      if (pending.length) {
        listener(pending.join("\n\n"));
        pending = [];
      }
      return () => { if (insert === listener) insert = undefined; };
    },
    subscribe(bridge: BrowserBridge, openChat: () => void) {
      const receive = (payload: BrowserContext) => {
        // Third-party URLs can include login parameters, fragments or credentials.
        const url = URL.parse(payload.url);
        const source = url && /^https?:$/.test(url.protocol) ? url.origin + url.pathname : "";
        const text = [payload.title, source, payload.eref, payload.selector, payload.text ?? payload.textSnippet ?? payload.label]
          .filter(Boolean).join("\n").trim();
        if (!text) return;
        if (insert) insert(text);
        else {
          pending.push(text);
          openChat();
        }
      };
      const context = bridge.onCoBrowserContext?.(receive);
      const picked = bridge.onCoBrowserElementPicked?.(receive);
      return () => { context?.(); picked?.(); };
    },
  };
}

export const BrowserDraftContext = createContext<ReturnType<typeof createBrowserDraft> | null>(null);

export function useBrowserDraft(openChat: () => void) {
  const [draft] = useState(createBrowserDraft);
  useEffect(() => {
    const bridge = (window as Window & { ovoDesktop?: BrowserBridge }).ovoDesktop;
    if (bridge) return draft.subscribe(bridge, openChat);
  }, [draft, openChat]);
  return draft;
}
