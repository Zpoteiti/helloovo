import { memo } from "react";
import { Streamdown } from "streamdown";
import { createCodePlugin } from "@streamdown/code";

const SAFE_LINK_RE = /^(https?:\/\/|mailto:|\/(?![/\\]))/i;

const codePlugin = createCodePlugin({
  themes: ["github-light", "github-dark"],
});

export const Markdown = memo(function Markdown({
  content,
  streaming = false,
}: {
  content: string;
  streaming?: boolean;
}) {
  return (
    <div className="prose-ovo">
      <Streamdown
        plugins={{ code: codePlugin }}
        mode={streaming ? "streaming" : "static"}
        isAnimating={streaming}
        caret={streaming ? "block" : undefined}
        lineNumbers={false}
        linkSafety={{ enabled: false }}
        controls={{
          code: { copy: true, download: false },
          table: { copy: true, download: false, fullscreen: false },
        }}
        urlTransform={(url) => (SAFE_LINK_RE.test(url) ? url : "")}
        components={{
          a: ({ node: _node, href, children, ...props }) => {
            const safe = href && SAFE_LINK_RE.test(href) ? href : undefined;
            if (!safe) return <span>{children}</span>;
            return (
              <a {...props} href={safe} target="_blank" rel="noreferrer noopener">
                {children}
              </a>
            );
          },
        }}
      >
        {content || ""}
      </Streamdown>
    </div>
  );
});
