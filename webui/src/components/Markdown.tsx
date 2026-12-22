// A small, dependency-free markdown renderer that returns React nodes (never
// HTML strings, so model output cannot inject markup). It covers what coding
// agents actually write: headings, lists, quotes, tables, links, inline code
// and fenced code with a copy button.
import { Fragment, useState, type ReactNode } from "react";
import { copyText } from "../lib/format";

/* ------------------------------------------------------------------ inline */

const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*\n]+\*)|(_[^_\n]+_)|(~~[^~]+~~)|(\[[^\]]+\]\([^)\s]+\))|(https?:\/\/[^\s<>)]+)/g;

function safeHref(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function renderInline(text: string, keyPrefix = "i"): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let index = 0;
  for (const match of text.matchAll(INLINE)) {
    const start = match.index ?? 0;
    if (start > last) nodes.push(text.slice(last, start));
    const token = match[0];
    const key = `${keyPrefix}-${index++}`;
    if (token.startsWith("`")) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith("**") || token.startsWith("__")) {
      nodes.push(<strong key={key}>{renderInline(token.slice(2, -2), key)}</strong>);
    } else if (token.startsWith("~~")) {
      nodes.push(<del key={key}>{renderInline(token.slice(2, -2), key)}</del>);
    } else if (token.startsWith("*") || token.startsWith("_")) {
      nodes.push(<em key={key}>{renderInline(token.slice(1, -1), key)}</em>);
    } else if (token.startsWith("[")) {
      const split = token.indexOf("](");
      const label = token.slice(1, split);
      const href = safeHref(token.slice(split + 2, -1));
      nodes.push(
        href ? (
          <a key={key} href={href} target="_blank" rel="noreferrer noopener">
            {renderInline(label, key)}
          </a>
        ) : (
          <Fragment key={key}>{label}</Fragment>
        ),
      );
    } else {
      const href = safeHref(token);
      nodes.push(
        href ? (
          <a key={key} href={href} target="_blank" rel="noreferrer noopener">
            {token}
          </a>
        ) : (
          <Fragment key={key}>{token}</Fragment>
        ),
      );
    }
    last = start + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

/* ------------------------------------------------------------------- code */

const HIGHLIGHT_LANGS = new Set(["js", "jsx", "ts", "tsx", "javascript", "typescript", "json", "bash", "sh", "shell", "zsh", "python", "py", "css", "html"]);

const TOKEN = /(\/\/[^\n]*|#[^\n]*|--[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|(\b(?:const|let|var|function|return|if|else|for|while|import|export|from|class|new|await|async|try|catch|throw|typeof|interface|type|def|elif|then|fi|do|done|echo|cd|npm|bun|node|git|sudo|true|false|null|undefined)\b)/g;

function highlightLine(line: string, key: string): ReactNode {
  if (!line) return "\n";
  const parts: ReactNode[] = [];
  let last = 0;
  let index = 0;
  for (const match of line.matchAll(TOKEN)) {
    const start = match.index ?? 0;
    if (start > last) parts.push(line.slice(last, start));
    const token = match[0];
    const className = match[1] ? "tok-com" : match[2] ? "tok-str" : match[3] ? "tok-num" : "tok-key";
    parts.push(
      <span key={`${key}-${index++}`} className={className}>
        {token}
      </span>,
    );
    last = start + token.length;
  }
  if (last < line.length) parts.push(line.slice(last));
  return <Fragment key={key}>{parts}{"\n"}</Fragment>;
}

function CodeBlock({ code, language }: { code: string; language: string }) {
  const [copied, setCopied] = useState(false);
  const highlight = HIGHLIGHT_LANGS.has(language.toLowerCase());
  return (
    <div className="code-block">
      <div className="code-block-head">
        <span>{language || "text"}</span>
        <button
          type="button"
          className="copy"
          onClick={async () => {
            if (await copyText(code)) {
              setCopied(true);
              setTimeout(() => setCopied(false), 1400);
            }
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre>
        <code>
          {highlight
            ? code.split("\n").map((line, index) => highlightLine(line, `l${index}`))
            : code}
        </code>
      </pre>
    </div>
  );
}

/* ------------------------------------------------------------------ blocks */

type Block =
  | { type: "p"; text: string }
  | { type: "heading"; level: number; text: string }
  | { type: "code"; code: string; language: string }
  | { type: "ul"; items: string[] }
  | { type: "ol"; items: string[]; start: number }
  | { type: "quote"; text: string }
  | { type: "hr" }
  | { type: "table"; head: string[]; rows: string[][] };

const TABLE_ROW = /^\s*\|(.+)\|\s*$/;
const TABLE_SEPARATOR = /^\s*\|?[\s:-]*-[-\s:|]*\|?\s*$/;

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let index = 0;

  const flushParagraph = (buffer: string[]) => {
    if (buffer.length === 0) return;
    blocks.push({ type: "p", text: buffer.join("\n") });
    buffer.length = 0;
  };

  while (index < lines.length) {
    const line = lines[index] as string;

    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = /^\s*```(\S*)\s*$/.exec(line);
    if (fence) {
      const language = fence[1] ?? "";
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index] as string)) {
        body.push(lines[index] as string);
        index += 1;
      }
      index += 1;
      blocks.push({ type: "code", code: body.join("\n"), language });
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: (heading[1] as string).length, text: heading[2] ?? "" });
      index += 1;
      continue;
    }

    if (/^\s*([-*_])\s*\1\s*\1[\s\S]*$/.test(line) && line.replace(/[\s-*_]/g, "") === "") {
      blocks.push({ type: "hr" });
      index += 1;
      continue;
    }

    if (TABLE_ROW.test(line) && index + 1 < lines.length && TABLE_SEPARATOR.test(lines[index + 1] as string)) {
      const head = splitRow(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && TABLE_ROW.test(lines[index] as string)) {
        rows.push(splitRow(lines[index] as string));
        index += 1;
      }
      blocks.push({ type: "table", head, rows });
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const body: string[] = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index] as string)) {
        body.push((lines[index] as string).replace(/^\s*>\s?/, ""));
        index += 1;
      }
      blocks.push({ type: "quote", text: body.join("\n") });
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index] as string)) {
        items.push((lines[index] as string).replace(/^\s*[-*+]\s+/, ""));
        index += 1;
      }
      blocks.push({ type: "ul", items });
      continue;
    }

    const ordered = /^\s*(\d+)[.)]\s+/.exec(line);
    if (ordered) {
      const start = Number(ordered[1]);
      const items: string[] = [];
      while (index < lines.length) {
        const match = /^\s*(\d+)[.)]\s+/.exec(lines[index] as string);
        if (!match) break;
        items.push((lines[index] as string).replace(/^\s*\d+[.)]\s+/, ""));
        index += 1;
      }
      blocks.push({ type: "ol", items, start });
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index] as string;
      if (!current.trim()) break;
      if (/^\s*```/.test(current) || /^#{1,6}\s+/.test(current) || /^\s*[-*+]\s+/.test(current) || /^\s*>\s?/.test(current)) break;
      if (TABLE_ROW.test(current) && index + 1 < lines.length && TABLE_SEPARATOR.test(lines[index + 1] as string)) break;
      paragraph.push(current);
      index += 1;
    }
    flushParagraph(paragraph);
  }

  return blocks;
}

function Paragraph({ text }: { text: string }) {
  const lines = text.split("\n");
  return (
    <p>
      {lines.map((line, index) => (
        <Fragment key={`l${index}`}>
          {renderInline(line, `p${index}`)}
          {index < lines.length - 1 ? <br /> : null}
        </Fragment>
      ))}
    </p>
  );
}

export function Markdown({ source }: { source: string }) {
  const blocks = parseMarkdown(source);
  return (
    <div className="md">
      {blocks.map((block, index) => {
        switch (block.type) {
          case "p":
            return <Paragraph key={index} text={block.text} />;
          case "heading": {
            const Tag = (`h${Math.min(block.level, 4)}` as "h1" | "h2" | "h3" | "h4");
            return <Tag key={index}>{renderInline(block.text, `h${index}`)}</Tag>;
          }
          case "code":
            return <CodeBlock key={index} code={block.code} language={block.language} />;
          case "ul":
            return (
              <ul key={index}>
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{renderInline(item, `u${index}-${itemIndex}`)}</li>
                ))}
              </ul>
            );
          case "ol":
            return (
              <ol key={index} start={block.start}>
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{renderInline(item, `o${index}-${itemIndex}`)}</li>
                ))}
              </ol>
            );
          case "quote":
            return <blockquote key={index}>{renderInline(block.text, `q${index}`)}</blockquote>;
          case "hr":
            return <hr key={index} />;
          case "table":
            return (
              <table key={index}>
                <thead>
                  <tr>
                    {block.head.map((cell, cellIndex) => (
                      <th key={cellIndex}>{renderInline(cell, `th${index}-${cellIndex}`)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {row.map((cell, cellIndex) => (
                        <td key={cellIndex}>{renderInline(cell, `td${index}-${rowIndex}-${cellIndex}`)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            );
          default:
            return null;
        }
      })}
    </div>
  );
}
