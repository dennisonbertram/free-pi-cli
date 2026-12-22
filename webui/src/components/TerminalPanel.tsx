// xterm.js terminal wired to a shell on the server. Keystrokes are POSTed,
// output arrives on an SSE stream, and the whole buffer can be copied out.
import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { api, subscribeTerminal, type TerminalChunk } from "../lib/api";
import { copyText } from "../lib/format";
import { CopyIcon, RefreshIcon, StopIcon, TrashIcon } from "./Icons";

interface TerminalPanelProps {
  cwd: string;
  active: boolean;
  onToast: (message: string, tone?: "info" | "error") => void;
}

const THEME = {
  background: "#ffffff",
  foreground: "#1c1c22",
  cursor: "#4f46e5",
  cursorAccent: "#ffffff",
  selectionBackground: "#dedcff",
  black: "#1c1c22",
  red: "#c0392b",
  green: "#15803d",
  yellow: "#a16207",
  blue: "#2563eb",
  magenta: "#7c3aed",
  cyan: "#0e7490",
  white: "#e5e5ea",
  brightBlack: "#8c8c98",
  brightRed: "#dc2626",
  brightGreen: "#16a34a",
  brightYellow: "#ca8a04",
  brightBlue: "#3b82f6",
  brightMagenta: "#8b5cf6",
  brightCyan: "#0891b2",
  brightWhite: "#f4f4f7",
};

export function TerminalPanel({ cwd, active, onToast }: TerminalPanelProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionRef = useRef<string | null>(null);
  const unsubscribeRef = useRef<() => void>(() => {});
  const [status, setStatus] = useState<"idle" | "opening" | "live" | "exited">("idle");
  const [shell, setShell] = useState<string>("");
  const [generation, setGeneration] = useState(0);
  const [stale, setStale] = useState(false);
  const sessionSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const sentSizeRef = useRef<string>("");

  const disconnect = useCallback(() => {
    unsubscribeRef.current();
    unsubscribeRef.current = () => {};
    const id = sessionRef.current;
    sessionRef.current = null;
    if (id) void api.closeTerminal(id).catch(() => undefined);
  }, []);

  const fit = useCallback(() => {
    const fitAddon = fitRef.current;
    const host = hostRef.current;
    if (!fitAddon || !host || host.clientWidth === 0 || host.clientHeight === 0) return undefined;
    try {
      fitAddon.fit();
    } catch {
      return undefined;
    }
    return termRef.current;
  }, []);

  // One xterm instance for the life of the panel; the shell behind it restarts.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 12.5,
      lineHeight: 1.35,
      cursorBlink: true,
      convertEol: true,
      scrollback: 5000,
      theme: THEME,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(host);
    termRef.current = term;
    fitRef.current = fitAddon;
    term.onData((data) => {
      const id = sessionRef.current;
      if (!id) return;
      void api.terminalInput(id, data).catch(() => undefined);
    });
    return () => {
      disconnect();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [disconnect]);

  // Open a shell once the panel has a real size, and reopen on Restart.
  useEffect(() => {
    if (!active) return;
    const term = fit();
    if (!term) return;
    let cancelled = false;
    setStatus("opening");
    term.reset();
    void api
      .openTerminal(cwd, term.cols, term.rows)
      .then((session) => {
        if (cancelled) {
          void api.closeTerminal(session.id).catch(() => undefined);
          return;
        }
        sessionRef.current = session.id;
        sessionSizeRef.current = { cols: session.cols, rows: session.rows };
        sentSizeRef.current = `${session.cols}x${session.rows}`;
        setShell(session.shell);
        setStale(false);
        setStatus("live");
        unsubscribeRef.current = subscribeTerminal(
          session.id,
          (chunk: TerminalChunk) => {
            if (chunk.kind === "data") term.write(chunk.data);
            else if (chunk.kind === "exit") {
              setStatus("exited");
              term.write(`\r\n\x1b[90m[shell exited${chunk.code !== null ? ` with code ${chunk.code}` : ""}]\x1b[0m\r\n`);
            }
          },
          () => setStatus("exited"),
        );
        term.focus();
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setStatus("exited");
        term.write(`\r\n\x1b[31m${error instanceof Error ? error.message : String(error)}\x1b[0m\r\n`);
      });
    return () => {
      cancelled = true;
      disconnect();
    };
  }, [active, cwd, generation, disconnect, fit]);

  // Keep xterm fitted to the panel while it is visible.
  useEffect(() => {
    if (!active) return;
    const host = hostRef.current;
    if (!host) return;
    const observer = new ResizeObserver(() => {
      const term = fit();
      const id = sessionRef.current;
      const size = sessionSizeRef.current;
      if (!term) return;
      // The pty keeps the size it was created with, so only tell the user when
      // the view no longer matches and a restart would help.
      if (size) setStale(term.cols !== size.cols || term.rows !== size.rows);
      const key = `${term.cols}x${term.rows}`;
      if (id && key !== sentSizeRef.current) {
        sentSizeRef.current = key;
        void api.terminalResize(id, term.cols, term.rows).catch(() => undefined);
      }
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [active, fit]);

  const copyLogs = () => {
    const term = termRef.current;
    if (!term) return;
    const selection = term.getSelection();
    const buffer = term.buffer.active;
    const lines: string[] = [];
    for (let index = 0; index < buffer.length; index += 1) {
      const line = buffer.getLine(index);
      if (line) lines.push(line.translateToString(true));
    }
    const text = (selection || lines.join("\n")).replace(/\n{3,}/g, "\n\n").trimEnd();
    void copyText(text).then((ok) => onToast(ok ? "Terminal logs copied." : "Could not copy.", ok ? "info" : "error"));
  };

  const restart = () => {
    disconnect();
    sessionSizeRef.current = null;
    setStale(false);
    setGeneration((value) => value + 1);
  };

  const clear = () => {
    termRef.current?.clear();
    termRef.current?.focus();
  };

  return (
    <div className="panel-body terminal-panel">
      <div className="panel-toolbar">
        <span className={`terminal-status ${status}`}>
          <span className="dot" />
          {status === "live" ? (shell || "shell") : status === "exited" ? "shell exited" : status === "opening" ? "starting…" : "idle"}
        </span>
        <span className="panel-toolbar-spacer" />
        {stale && status === "live" ? (
          <button type="button" className="chip small accent" onClick={restart} title="Restart the shell so it uses the new width">
            Fit shell
          </button>
        ) : null}
        <button type="button" className="chip small" onClick={copyLogs} title="Copy the whole terminal buffer">
          <CopyIcon size={13} />
          <span className="chip-label">Copy logs</span>
        </button>
        <button type="button" className="icon-btn" onClick={clear} aria-label="Clear the terminal" title="Clear">
          <TrashIcon size={15} />
        </button>
        <button type="button" className="icon-btn" onClick={restart} aria-label="Restart the shell" title="Restart shell">
          {status === "opening" ? <StopIcon size={13} /> : <RefreshIcon size={15} />}
        </button>
      </div>
      <div className="terminal-host" ref={hostRef} />
    </div>
  );
}
