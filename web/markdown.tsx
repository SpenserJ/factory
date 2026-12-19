import ReactMarkdown from "react-markdown";
import gfm from "remark-gfm";
import type { ReactNode } from "react";

function evidenceLink(url: string | undefined, label: ReactNode) {
  if (!url) return label;
  if (!/^https?:\/\//i.test(url))
    return (
      <>
        {label} (<code>{url}</code>)
      </>
    );
  return (
    <a href={url} target="_blank" rel="noreferrer">
      {label || url}
    </a>
  );
}

export function Patch({ text }: { text: string }) {
  return (
    <pre className="patch">
      {text.split("\n").map((line, i) => (
        <span key={i} className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : undefined}>
          {line}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}

export function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[gfm]}
        components={{
          img: ({ src, alt }) => evidenceLink(typeof src === "string" ? src : undefined, alt),
          a: ({ href, children }) => evidenceLink(href, children),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
