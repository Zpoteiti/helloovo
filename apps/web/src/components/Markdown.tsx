import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

const SAFE_LINK_RE = /^(https?:\/\/|mailto:|\/(?![/\\]))/i;

export function Markdown({ content }: { content: string }) {
  return (
    <div className="prose-ovo">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => (SAFE_LINK_RE.test(url) ? url : "")}
        components={{
          a: ({ node: _node, href, children, ...props }) => {
            const safe = href && SAFE_LINK_RE.test(href) ? href : "#";
            return (
              <a {...props} href={safe} target="_blank" rel="noreferrer noopener">
                {children}
              </a>
            );
          },
          table: ({ node: _node, children, ...props }) => (
            <div className="ovo-table-scroll">
              <table {...props}>{children}</table>
            </div>
          ),
        }}
      >
        {content || ""}
      </ReactMarkdown>
    </div>
  );
}
