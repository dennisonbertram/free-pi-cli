// Modal dialogs: destructive confirmations, rename, and pi extension prompts.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ExtensionUiRequest } from "../lib/api";

function Overlay({ children, onClose }: { children: ReactNode; onClose?: () => void }) {
  useEffect(() => {
    if (!onClose) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return <div className="overlay">{children}</div>;
}

export function ConfirmDialog(props: {
  title: string;
  message?: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Overlay onClose={props.onCancel}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={props.title}>
        <h3>{props.title}</h3>
        {props.message ? <p>{props.message}</p> : null}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={props.onCancel}>
            Cancel
          </button>
          <button type="button" className={`btn ${props.danger ? "danger" : "primary"}`} onClick={props.onConfirm} autoFocus>
            {props.confirmLabel ?? "Confirm"}
          </button>
        </div>
      </div>
    </Overlay>
  );
}

export function PromptDialog(props: {
  title: string;
  label?: string;
  initial?: string;
  confirmLabel?: string;
  onCancel: () => void;
  onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState(props.initial ?? "");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.select(), []);
  return (
    <Overlay onClose={props.onCancel}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={props.title}>
        <h3>{props.title}</h3>
        {props.label ? <p>{props.label}</p> : null}
        <input
          ref={input}
          autoFocus
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && value.trim()) props.onSubmit(value.trim());
          }}
        />
        <div className="modal-actions">
          <button type="button" className="btn" onClick={props.onCancel}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={!value.trim()} onClick={() => props.onSubmit(value.trim())}>
            {props.confirmLabel ?? "Save"}
          </button>
        </div>
      </div>
    </Overlay>
  );
}

/** Dialogs pi extensions raise over the RPC protocol (login, model pickers, asks). */
export function ExtensionDialog({
  request,
  onRespond,
}: {
  request: ExtensionUiRequest;
  onRespond: (response: { value?: string; confirmed?: boolean; cancelled?: boolean }) => void;
}) {
  const [value, setValue] = useState(request.method === "editor" ? (request.prefill ?? "") : "");

  if (request.method === "select") {
    return (
      <Overlay onClose={() => onRespond({ cancelled: true })}>
        <div className="modal" role="dialog" aria-modal="true">
          <h3>{request.title}</h3>
          <div className="option-list">
            {request.options.map((option) => (
              <button key={option} type="button" onClick={() => onRespond({ value: option })}>
                {option}
              </button>
            ))}
          </div>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={() => onRespond({ cancelled: true })}>
              Cancel
            </button>
          </div>
        </div>
      </Overlay>
    );
  }

  if (request.method === "confirm") {
    return (
      <ConfirmDialog
        title={request.title}
        message={request.message}
        confirmLabel="Yes"
        onConfirm={() => onRespond({ confirmed: true })}
        onCancel={() => onRespond({ cancelled: true })}
      />
    );
  }

  if (request.method === "input") {
    return (
      <PromptDialog
        title={request.title}
        label={request.placeholder}
        onCancel={() => onRespond({ cancelled: true })}
        onSubmit={(submitted) => onRespond({ value: submitted })}
      />
    );
  }

  return (
    <Overlay onClose={() => onRespond({ cancelled: true })}>
      <div className="modal" role="dialog" aria-modal="true">
        <h3>{request.method === "editor" ? request.title : "Message from Freepi"}</h3>
        <textarea
          autoFocus
          rows={6}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={request.method === "editor" ? "Write your answer…" : undefined}
        />
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => onRespond({ cancelled: true })}>
            Cancel
          </button>
          <button type="button" className="btn primary" onClick={() => onRespond({ value })}>
            Send
          </button>
        </div>
      </div>
    </Overlay>
  );
}
