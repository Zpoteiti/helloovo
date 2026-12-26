import type { ReactNode } from "react";

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-i${index++}`;
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch) {
        const href = linkMatch[2] ?? "#";
        const safe = /^(https?:\/\/|mailto:|\/(?![/\\]))/i.test(href) ? href : "#";
        nodes.push(
          <a key={key} href={safe} target="_blank" rel="noreferrer noopener">
            {linkMatch[1]}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

function renderBlock(block: string, key: string): ReactNode {
  const lines = block.split("\n");
  const first = lines[0] ?? "";
  if (/^###\s+/.test(first)) {
    return <h3 key={key}>{renderInline(first.replace(/^###\s+/, ""), key)}</h3>;
  }
  if (/^##\s+/.test(first)) {
    return <h2 key={key}>{renderInline(first.replace(/^##\s+/, ""), key)}</h2>;
  }
  if (/^#\s+/.test(first)) {
    return <h1 key={key}>{renderInline(first.replace(/^#\s+/, ""), key)}</h1>;
  }
  if (/^---+$/.test(first.trim())) {
    return <hr key={key} className="border-border" />;
  }
  if (lines.every((line) => /^>\s?/.test(line))) {
    return (
      <blockquote key={key}>
        {lines.map((line, i) => (
          <span key={i}>
            {renderInline(line.replace(/^>\s?/, ""), `${key}-q${i}`)}
            {i < lines.length - 1 ? <br /> : null}
          </span>
        ))}
      </blockquote>
    );
  }
  if (lines.every((line) => /^\s*[-*+]\s+/.test(line))) {
    return (
      <ul key={key}>
        {lines.map((line, i) => (
          <li key={i}>{renderInline(line.replace(/^\s*[-*+]\s+/, ""), `${key}-u${i}`)}</li>
        ))}
      </ul>
    );
  }
  if (lines.every((line) => /^\s*\d+[.)]\s+/.test(line))) {
    return (
      <ol key={key}>
        {lines.map((line, i) => (
          <li key={i}>{renderInline(line.replace(/^\s*\d+[.)]\s+/, ""), `${key}-o${i}`)}</li>
        ))}
      </ol>
    );
  }
  return (
    <p key={key}>
      {lines.map((line, i) => (
        <span key={i}>
          {renderInline(line, `${key}-p${i}`)}
          {i < lines.length - 1 ? <br /> : null}
        </span>
      ))}
    </p>
  );
}

export function Markdown({ content }: { content: string }) {
  const source = content || "";
  const fence = /```([\w+-]*)\n?([\s\S]*?)```/g;
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  const renderPlain = (chunk: string, prefix: string) => {
    const blocks = chunk.split(/\n{2,}/);
    return blocks
      .map((block) => block.trim())
      .filter(Boolean)
      .map((block, i) => renderBlock(block, `${prefix}-b${i}`));
  };

  while ((match = fence.exec(source)) !== null) {
    if (match.index > lastIndex) {
      parts.push(...renderPlain(source.slice(lastIndex, match.index), `t${idx}`));
    }
    const lang = match[1] ?? "";
    const code = match[2] ?? "";
    parts.push(
      <pre key={`code-${idx}`} data-lang={lang || undefined}>
        <code>{code.replace(/\n$/, "")}</code>
      </pre>,
    );
    lastIndex = match.index + match[0].length;
    idx += 1;
  }
  if (lastIndex < source.length) {
    parts.push(...renderPlain(source.slice(lastIndex), `t${idx}`));
  }
  if (parts.length === 0 && source.trim()) {
    parts.push(...renderPlain(source, "root"));
  }
  return <div className="prose-ovo">{parts}</div>;
}
