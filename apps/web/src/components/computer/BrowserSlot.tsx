import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n";
import { InlineAlert } from "../ui";

type State = { visible: boolean };
type Desktop = {
  cobrowserState: () => Promise<State>;
  cobrowserSetBounds: (box: { hostManaged: true; x: number; y: number; width: number; height: number } | null) => Promise<State>;
  cobrowserSetVisible: (visible: boolean) => Promise<State>;
  onCoBrowserStatus: (callback: (state: State) => void) => () => void;
};
const client = typeof window === "undefined" ? undefined : (window as Window & { ovoDesktop?: Desktop }).ovoDesktop;
export const hasBrowser = Boolean(client?.cobrowserSetVisible && client?.cobrowserSetBounds);

// A native open (tray, agent or shortcut) must select the same tab as a user click.
export function useNativeBrowser(onOpen: () => void, onClose: () => void) {
  const sync = useEffectEvent((visible: boolean) => visible ? onOpen() : onClose());
  useEffect(() => {
    if (!hasBrowser || !client) return;
    let current: boolean | undefined, disposed = false;
    const receive = ({ visible }: State) => {
      if (disposed || visible === current) return;
      current = visible;
      sync(visible);
    };
    const off = client.onCoBrowserStatus(receive);
    void client.cobrowserState().then(state => {
      if (current === undefined) receive(state);
    }).catch(err => console.warn("[browser] state", err));
    return () => { disposed = true; off(); };
  }, []);
}

export function BrowserSlot({ covered }: { covered: boolean }) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el || !client) return;
    let disposed = false, shown = false;
    const report = (err: unknown) => {
      if (disposed) return;
      console.warn("[browser] layout", err);
      setFailed(true);
    };
    const layout = () => {
      const { x, y, width, height } = el.getBoundingClientRect();
      // Native WebContentsViews draw above DOM menus. Temporarily give them zero area.
      const hidden = el.dataset.covered === "true";
      void client.cobrowserSetBounds({ hostManaged: true, x, y, width: hidden ? 0 : width, height: hidden ? 0 : height })
        .then(() => {
          if (!disposed && !shown) {
            shown = true;
            return client.cobrowserSetVisible(true);
          }
        }).catch(report);
    };
    layout();
    const size = new ResizeObserver(layout);
    size.observe(el);
    const menu = new MutationObserver(layout);
    menu.observe(el, { attributes: true, attributeFilter: ["data-covered"] });
    window.addEventListener("resize", layout);
    return () => {
      disposed = true;
      size.disconnect();
      menu.disconnect();
      window.removeEventListener("resize", layout);
      if (shown) void client.cobrowserSetVisible(false).catch(err => console.warn("[browser] hide", err));
      void client.cobrowserSetBounds(null).catch(err => console.warn("[browser] release", err));
    };
  }, []);
  return <div ref={host} data-ovo-browser-host data-covered={covered} className="min-h-0 flex-1">
    {failed && <InlineAlert tone="error">{t("common.error")}</InlineAlert>}
  </div>;
}
