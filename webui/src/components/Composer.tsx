// Message composer: auto-growing textarea, paste-to-attach images, model and
// reasoning-effort pickers, send/stop.
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import type { AgentState, ModelOption } from "../lib/api";
import { ArrowUpIcon, BrainIcon, CheckIcon, ChevronDownIcon, CloseIcon, SearchIcon, StopIcon } from "./Icons";
import { Popover } from "./Popover";

export interface Attachment {
  data: string;
  mimeType: string;
}

export interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: (text: string, images: Attachment[]) => void;
  onStop: () => void;
  streaming: boolean;
  booting: boolean;
  disabled?: boolean;
  models: ModelOption[];
  state: AgentState | null;
  /** Catalog default, shown before a session reports its own model. */
  defaultModel?: string;
  /** Model picked before the first message, applied when the session is created. */
  pendingModel?: { provider: string; id: string; name?: string } | null;
  /** Reasoning effort picked before the first message. */
  pendingThinking?: string | null;
  onModelChange: (provider: string, id: string) => void;
  onThinkingChange: (level: string) => void;
  placeholder?: string;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "max"] as const;
// Levels the runtime reports for the current model; the static list covers the home screen,
// where no session exists yet to ask. Picks outside the reported set are clamped by the runtime.

export function Composer(props: ComposerProps) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const modelButton = useRef<HTMLButtonElement>(null);
  const thinkingButton = useRef<HTMLButtonElement>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [modelMenu, setModelMenu] = useState(false);
  const [thinkingMenu, setThinkingMenu] = useState(false);
  const [modelQuery, setModelQuery] = useState("");

  useEffect(() => {
    const element = textarea.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 260)}px`;
  }, [props.value]);

  useEffect(() => {
    if (!props.streaming) textarea.current?.focus();
  }, [props.streaming]);

  // Before a session exists, the chip shows the model that chat will run, so the menu marks it too.
  const defaultOption = props.models.find((model) => model.id === props.defaultModel);
  const currentModel =
    props.state?.model ??
    props.pendingModel ??
    (defaultOption ? { provider: defaultOption.provider, id: defaultOption.id, name: defaultOption.name } : undefined);
  const thinkingLevel = props.state?.thinkingLevel ?? props.pendingThinking ?? "medium";
  const thinkingLevels: readonly string[] = props.state?.thinkingLevels?.length ? props.state.thinkingLevels : THINKING_LEVELS;
  const catalogName = (id?: string) => props.models.find((model) => model.id === id)?.name;
  const modelLabel =
    catalogName(currentModel?.id) ??
    currentModel?.name ??
    currentModel?.id ??
    catalogName(props.defaultModel) ??
    props.defaultModel ??
    "Model";

  const filteredModels = useMemo(() => {
    const needle = modelQuery.trim().toLowerCase();
    if (!needle) return props.models;
    return props.models.filter((model) => `${model.name} ${model.id}`.toLowerCase().includes(needle));
  }, [props.models, modelQuery]);

  const canSend = (props.value.trim().length > 0 || attachments.length > 0) && !props.streaming && !props.disabled;

  const submit = () => {
    if (!canSend) return;
    props.onSend(props.value.trim(), attachments);
    props.onChange("");
    setAttachments([]);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.items]
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (files.length === 0) return;
    event.preventDefault();
    for (const file of files.slice(0, 4)) {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result ?? "");
        const comma = result.indexOf(",");
        if (comma < 0) return;
        setAttachments((current) => [...current, { mimeType: file.type, data: result.slice(comma + 1) }]);
      };
      reader.readAsDataURL(file);
    }
  };

  return (
    <div className="composer-wrap">
      <div className="composer">
        {attachments.length > 0 ? (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", padding: "12px 14px 0" }}>
            {attachments.map((image, index) => (
              <div key={index} style={{ position: "relative" }}>
                <img
                  src={`data:${image.mimeType};base64,${image.data}`}
                  alt="attachment"
                  style={{ width: 56, height: 56, objectFit: "cover", borderRadius: 8, border: "1px solid var(--border)" }}
                />
                <button
                  type="button"
                  className="icon-btn"
                  style={{ position: "absolute", top: -6, right: -6, background: "var(--surface)", border: "1px solid var(--border)", width: 20, height: 20 }}
                  onClick={() => setAttachments((current) => current.filter((_, i) => i !== index))}
                  aria-label="Remove attachment"
                >
                  <CloseIcon size={11} />
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <textarea
          ref={textarea}
          value={props.value}
          onChange={(event) => props.onChange(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          rows={1}
          spellCheck={false}
          placeholder={props.placeholder ?? "Ask Freepi to build, fix, or explain something…"}
          aria-label="Message"
        />

        <div className="composer-bar">
          <button type="button" className="chip" ref={modelButton} onClick={() => setModelMenu((open) => !open)}>
            <span className="chip-label">{modelLabel}</span>
            <ChevronDownIcon size={12} />
          </button>

          <button type="button" className="chip" ref={thinkingButton} onClick={() => setThinkingMenu((open) => !open)}>
            <BrainIcon size={13} />
            <span className="chip-label">{thinkingLevel}</span>
          </button>

          <div className="composer-hint">
            {props.streaming ? <span>Working… press Esc to stop</span> : <span>Enter to send · Shift+Enter for a new line</span>}
          </div>

          {props.streaming ? (
            <button type="button" className="send-btn stop" onClick={props.onStop} aria-label="Stop generating" title="Stop">
              <StopIcon size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="send-btn"
              onClick={submit}
              disabled={!canSend}
              aria-label="Send message"
              title="Send"
            >
              <ArrowUpIcon size={16} />
            </button>
          )}
        </div>
      </div>

      {modelMenu ? (
        <Popover anchor={modelButton} onClose={() => setModelMenu(false)} width={340}>
          <div style={{ padding: "6px 6px 4px" }}>
            <div className="search">
              <SearchIcon size={13} />
              <input
                autoFocus
                value={modelQuery}
                onChange={(event) => setModelQuery(event.target.value)}
                placeholder="Filter models"
                spellCheck={false}
              />
            </div>
          </div>
          {filteredModels.length === 0 ? <div className="menu-empty">No models available.</div> : null}
          {filteredModels.map((model) => {
            const active = model.provider === currentModel?.provider && model.id === currentModel?.id;
            return (
              <button
                key={`${model.provider}:${model.id}`}
                type="button"
                className={`menu-item${active ? " active" : ""}`}
                onClick={() => {
                  setModelMenu(false);
                  props.onModelChange(model.provider, model.id);
                }}
                title={`${model.provider} · ${model.id}`}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{model.name}</span>
                {active ? <CheckIcon size={13} /> : null}
                {model.access === "free_unlimited" || model.access === "free" ? (
                  <span className="tag free">free</span>
                ) : model.access === "premium_only" ? (
                  <span className="tag premium">credits</span>
                ) : model.usage ? (
                  <span className="tag">{model.usage}</span>
                ) : null}
              </button>
            );
          })}
        </Popover>
      ) : null}

      {thinkingMenu ? (
        <Popover anchor={thinkingButton} onClose={() => setThinkingMenu(false)} width={220} align="start">
          <div className="menu-label">Reasoning effort</div>
          {thinkingLevels.map((level) => {
            const active = thinkingLevel === level;
            return (
              <button
                key={level}
                type="button"
                className={`menu-item${active ? " active" : ""}`}
                onClick={() => {
                  setThinkingMenu(false);
                  props.onThinkingChange(level);
                }}
              >
                {level}
                {active ? <CheckIcon size={13} /> : null}
              </button>
            );
          })}
        </Popover>
      ) : null}
    </div>
  );
}
