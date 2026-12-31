import { lazy, Suspense, type ComponentType } from "react";

type Props = { content: string };

function PlainText({ content }: Props) {
  return <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{content}</div>;
}

// File browsing and settings rarely need the full chat renderer. Preserve readable
// text even if the browser is offline when a previously unused chunk is requested.
const Renderer = lazy<ComponentType<Props>>(async () => {
  try {
    return { default: (await import("./Markdown")).Markdown };
  } catch (error) {
    console.error("Could not load formatted text", error);
    return { default: PlainText };
  }
});

export function DeferredMarkdown(props: Props) {
  return <Suspense fallback={<PlainText {...props} />}><Renderer {...props} /></Suspense>;
}
