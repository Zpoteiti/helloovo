import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatHeader } from "../src/components/chat/ChatHeader";
import {
  ComputerPanelContext,
  useComputerPanel,
  type ComputerPanelState,
} from "../src/components/computer/computerPanelContext";
import { I18nProvider } from "../src/lib/i18n";
import { en } from "../src/lib/i18n-en";
import { zh } from "../src/lib/i18n-zh";

const panelState: ComputerPanelState = {
  failed: false,
  visible: false,
  show: () => undefined,
  toggleTerminal: () => undefined,
  hide: () => undefined,
};

function PanelConsumer() {
  const { visible } = useComputerPanel();
  return <span>{String(visible)}</span>;
}

describe("group mirror header and computer panel context", () => {
  it("renders group mirror as read-only without a personal-resource share toggle", () => {
    const client = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <I18nProvider>
          <MemoryRouter>
            <ComputerPanelContext.Provider value={panelState}>
              <ChatHeader
                streaming={false}
                isChannelMirror={true}
                isGroupMirror={true}
                isSideQuest={false}
                devices={[]}
                devicesLoading={false}
              />
            </ComputerPanelContext.Provider>
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain("Group mirror");
    expect(html).toContain("Read-only channel mirror");
    expect(html).not.toContain('role="switch"');
    expect(html).not.toContain("personal resources");
  });

  it("keeps EN/ZH translation keys in parity without chat.groupShareToggle", () => {
    const enKeys = Object.keys(en).sort();
    const zhKeys = Object.keys(zh).sort();
    expect(zhKeys).toEqual(enKeys);
    expect(enKeys).not.toContain("chat.groupShareToggle");
  });

  it("provides computer panel state from the standalone context module", () => {
    expect(() => renderToStaticMarkup(<PanelConsumer />)).toThrow("ComputerPanel is required");
    expect(
      renderToStaticMarkup(
        <ComputerPanelContext.Provider value={{ ...panelState, visible: true }}>
          <PanelConsumer />
        </ComputerPanelContext.Provider>,
      ),
    ).toBe("<span>true</span>");
  });
});
