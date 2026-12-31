/**
 * Co-Browser layout math (PURE). The native WebContentsViews occupy a reserved
 * right-side panel while the host renderer is padded by `reservedRightPx`, so
 * the browser never covers the chat area.
 */

import type { CoBrowserBounds } from "../../shared/ipc-contract";

export const COBROWSER_TOOLBAR_HEIGHT = 96;
export const COBROWSER_SPLITTER_WIDTH = 6;
export const COBROWSER_MIN_WIDTH_PERCENT = 15;
export const COBROWSER_MAX_WIDTH_PERCENT = 80;

export function clampCobrowserWidthPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 40;
  return Math.min(COBROWSER_MAX_WIDTH_PERCENT, Math.max(COBROWSER_MIN_WIDTH_PERCENT, percent));
}

export interface CobrowserLayout {
  visible: boolean;
  panelWidthPx: number;
  /** CSS padding-right the host renderer must reserve so chat is never covered. */
  reservedRightPx: number;
  panel: CoBrowserBounds;
  toolbar: CoBrowserBounds;
  page: CoBrowserBounds;
}

export function computeCobrowserLayout(input: {
  windowWidth: number;
  windowHeight: number;
  widthPercent: number;
  visible: boolean;
  viewportBounds?: CoBrowserBounds | null;
}): CobrowserLayout {
  const windowWidth = Math.max(0, Math.round(input.windowWidth));
  const windowHeight = Math.max(0, Math.round(input.windowHeight));
  const widthPercent = clampCobrowserWidthPercent(input.widthPercent);
  if (!input.visible) {
    const empty = { x: windowWidth, y: 0, width: 0, height: 0 };
    return {
      visible: false,
      panelWidthPx: 0,
      reservedRightPx: 0,
      panel: empty,
      toolbar: empty,
      page: empty,
    };
  }
  if (input.viewportBounds) {
    const panelWidth = Math.round(input.viewportBounds.width);
    const panelX = Math.round(input.viewportBounds.x);
    const panelY = Math.round(input.viewportBounds.y);
    const panelHeight = Math.round(input.viewportBounds.height);
    const toolbarHeight = Math.min(panelHeight, COBROWSER_TOOLBAR_HEIGHT);
    return {
      visible: true,
      panelWidthPx: panelWidth,
      // Tabbed renderers allocate their viewport. Legacy renderers still need the inset.
      reservedRightPx: input.viewportBounds.hostManaged ? 0 : Math.max(0, windowWidth - panelX),
      panel: { x: panelX, y: panelY, width: panelWidth, height: panelHeight },
      toolbar: { x: panelX, y: panelY, width: panelWidth, height: toolbarHeight },
      page: {
        x: panelX,
        y: panelY + toolbarHeight,
        width: panelWidth,
        height: Math.max(0, panelHeight - toolbarHeight),
      },
    };
  }
  const panelWidth = Math.min(windowWidth, Math.max(0, Math.round((windowWidth * widthPercent) / 100)));
  const panelX = Math.max(0, windowWidth - panelWidth);
  const splitterWidth = Math.min(panelWidth, COBROWSER_SPLITTER_WIDTH);
  const contentX = panelX + splitterWidth;
  const contentWidth = Math.max(0, panelWidth - splitterWidth);
  const toolbarHeight = Math.min(windowHeight, COBROWSER_TOOLBAR_HEIGHT);
  const pageHeight = Math.max(0, windowHeight - toolbarHeight);
  return {
    visible: true,
    panelWidthPx: panelWidth,
    reservedRightPx: panelWidth,
    panel: { x: panelX, y: 0, width: panelWidth, height: windowHeight },
    toolbar: { x: contentX, y: 0, width: contentWidth, height: toolbarHeight },
    page: { x: contentX, y: toolbarHeight, width: contentWidth, height: pageHeight },
  };
}
