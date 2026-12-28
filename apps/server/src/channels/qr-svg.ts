import { renderSVG } from "uqr";

export function renderQrSvg(
  content: string,
  options: { border?: number } = {},
): string {
  if (!content) throw new Error("QR content is required");
  const border = Math.max(0, Math.floor(options.border ?? 4));
  return renderSVG(content, {
    border,
    whiteColor: "#ffffff",
    blackColor: "#111111",
  });
}

export function renderQrDataUri(
  content: string,
  options: { border?: number } = {},
): string {
  if (content.startsWith("data:image/")) return content;
  const svg = renderQrSvg(content, options);
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}
