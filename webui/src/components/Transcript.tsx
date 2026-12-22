// The conversation itself: user turns, assistant turns with thinking, tool
// calls and markdown, plus inline notices.
import { memo, useState } from "react";
import type { ChatItem, ThinkingBlock, ToolBlock } from "../lib/chat";
import { copyText, formatDuration, toolLabel, toolSummary } from "../lib/format";
import {
  AlertIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  InfoIcon,
  Logo,
  toolIcon,
} from "./Icons";
import { Markdown } from "./Markdown";

function ToolCard({ block }: { block: ToolBlock }) {
  const [open, setOpen] = useState(false);
  const Icon = toolIcon(block.name);
  const summary = toolSummary(block.name, block.args);
  const hasBody = Boolean(block.output) || (block.args && Object.keys(block.args as object).length > 0);
  return (
    <div className="tool-card">
      <button
        type="button"
        className="tool-head"
        onClick={() => hasBody && setOpen((value) => !value)}
        aria-expanded={open}
        style={{ cursor: hasBody ? "pointer" : "default" }}
      >
        <span className="tool-icon">
          <Icon size={13} />
        </span>
        <span className="tool-name">{toolLabel(block.name)}</span>
        {summary ? <span className="tool-summary">{summary}</span> : null}
        <span className={`tool-status${block.status === "error" ? " error" : ""}`}>
          {block.status === "running" ? (
            <span className="spinner" aria-label="Running" />
          ) : block.status === "error" ? (
            <AlertIcon size={12} />
          ) : (
            <CheckIcon size={12} />
          )}
          {block.status === "running" ? "running" : block.status === "error" ? "failed" : formatDuration(block.durationMs) || "done"}
        </span>
        {hasBody ? open ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} /> : null}
      </button>
      {open && hasBody ? (
        <div className="tool-body">
          {block.args && Object.keys(block.args as object).length > 0 ? (
            <div className="section">
              <span className="label">Arguments</span>
              {JSON.stringify(block.args, null, 2)}
            </div>
          ) : null}
          {block.output ? (
            <div className="section">
              <span className="label">Output</span>
              {block.output}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Thinking({ block, streaming }: { block: ThinkingBlock; streaming: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="thinking">
      <button type="button" className="thinking-toggle" onClick={() => setOpen((value) => !value)}>
        <BrainIcon size={13} />
        {streaming ? "Thinking…" : "Thought process"}
        {open ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
      </button>
      {open ? <div className="thinking-body">{block.text}</div> : null}
    </div>
  );
}

function AssistantMessage({ item }: { item: Extract<ChatItem, { kind: "assistant" }> }) {
  const lastTextIndex = (() => {
    for (let i = item.blocks.length - 1; i >= 0; i--) if (item.blocks[i]?.type === "text") return i;
    return -1;
  })();
  const copyable = item.blocks
    .filter((block) => block.type === "text")
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n\n");
  return (
    <div className="msg agent">
      <span className="msg-avatar agent">
        <Logo />
      </span>
      <div className="msg-body">
        {item.blocks.map((block, index) => {
          if (block.type === "thinking") return <Thinking key={index} block={block} streaming={item.streaming} />;
          if (block.type === "tool") return <ToolCard key={block.callId || index} block={block} />;
          return (
            <div key={index} className="assistant-text">
              <Markdown source={block.text} />
              {item.streaming && index === lastTextIndex ? <span className="caret" /> : null}
            </div>
          );
        })}
        {item.streaming && item.blocks.length === 0 ? (
          <div className="msg-meta">
            <span className="spinner" /> thinking
          </div>
        ) : null}
        {item.error ? <div className="msg-error">{item.error}</div> : null}
        {!item.streaming && copyable ? (
          <div className="msg-meta">
            {item.model ? <span>{item.model}</span> : null}
            <button type="button" onClick={() => void copyText(copyable)} title="Copy message">
              <CopyIcon size={12} />
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function UserMessage({ item }: { item: Extract<ChatItem, { kind: "user" }> }) {
  return (
    <div className="msg user">
      <div className="bubble">
        {item.text}
        {item.images.length > 0 ? (
          <div className="attachments">
            {item.images.map((image, index) => (
              <img key={index} src={`data:${image.mimeType};base64,${image.data}`} alt="attachment" />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function Notice({ item }: { item: Extract<ChatItem, { kind: "notice" }> }) {
  const Icon = item.tone === "info" ? InfoIcon : AlertIcon;
  return (
    <div className={`notice ${item.tone}`}>
      <Icon size={14} />
      <div className="notice-text">
        {item.title ? <strong>{item.title}: </strong> : null}
        {item.text}
      </div>
    </div>
  );
}

export const Transcript = memo(function Transcript({ items }: { items: ChatItem[] }) {
  return (
    <>
      {items.map((item) => {
        if (item.kind === "user") return <UserMessage key={item.id} item={item} />;
        if (item.kind === "assistant") return <AssistantMessage key={item.id} item={item} />;
        return <Notice key={item.id} item={item} />;
      })}
    </>
  );
});
