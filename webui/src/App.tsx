// App shell: owns the session list, the open chat, its event stream and the
// composer state.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, subscribe, type AgentState, type Bootstrap, type ExtensionUiRequest, type ServerMessage, type SessionSummary } from "./lib/api";
import { historyToItems, nextId, reduceEvent, type ChatItem } from "./lib/chat";
import { basename, copyText } from "./lib/format";
import { Composer, type Attachment } from "./components/Composer";
import { ConfirmDialog, ExtensionDialog, PromptDialog } from "./components/Dialog";
import { ArrowUpIcon, ChevronDownIcon, Logo, PanelIcon, SidebarIcon } from "./components/Icons";
import { Popover } from "./components/Popover";
import { SidePanel, type PanelTab } from "./components/SidePanel";
import { Sidebar } from "./components/Sidebar";
import { Toasts, type Toast } from "./components/Toasts";
import { Transcript } from "./components/Transcript";

const SUGGESTIONS = [
  { title: "Explain this codebase", prompt: "Give me a tour of this codebase: what it does, how it is structured, and where I should start reading." },
  { title: "Fix a failing test", prompt: "Run the test suite, find the first failing test, explain why it fails, and fix it." },
  { title: "Add a feature", prompt: "Add a small, well-tested feature to this project. Ask me what I want if it is ambiguous." },
  { title: "Review my changes", prompt: "Review the uncommitted changes in this repo for bugs, security issues and missing tests." },
];

export function App() {
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cwd, setCwd] = useState("");
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [state, setState] = useState<AgentState | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [booting, setBooting] = useState(false);
  const [draft, setDraft] = useState("");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [pendingDelete, setPendingDelete] = useState<SessionSummary | null>(null);
  const [pendingRename, setPendingRename] = useState<SessionSummary | null>(null);
  const [extensionRequest, setExtensionRequest] = useState<ExtensionUiRequest | null>(null);
  const [statusText, setStatusText] = useState<string | undefined>(undefined);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => typeof localStorage !== "undefined" && localStorage.getItem("freepi.sidebar") === "collapsed",
  );
  // Picks made before the first message: there is no session to store them on yet.
  const [pendingModel, setPendingModel] = useState<{ provider: string; id: string; name?: string } | null>(null);
  const [pendingThinking, setPendingThinking] = useState<string | null>(null);
  const [showJump, setShowJump] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [panel, setPanel] = useState<PanelTab | null>(() => {
    const saved = typeof localStorage === "undefined" ? null : localStorage.getItem("freepi.panel");
    return saved === "files" || saved === "terminal" ? saved : null;
  });

  const lastPanelRef = useRef<PanelTab>("files");

  useEffect(() => {
    if (panel) lastPanelRef.current = panel;
    try {
      if (panel) localStorage.setItem("freepi.panel", panel);
      else localStorage.removeItem("freepi.panel");
    } catch {
      // Storage can be blocked; the panel still works for this page.
    }
  }, [panel]);

  const itemsRef = useRef<ChatItem[]>([]);
  const activeIdRef = useRef<string | null>(null);
  const createRef = useRef<Promise<string> | null>(null);
  const streamRef = useRef<(() => void) | null>(null);
  const readyRef = useRef(new Map<string, () => void>());
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const menuButton = useRef<HTMLButtonElement>(null);
  const toastSeq = useRef(0);

  const setItemsSafe = useCallback((next: ChatItem[] | ((prev: ChatItem[]) => ChatItem[])) => {
    const value = typeof next === "function" ? next(itemsRef.current) : next;
    itemsRef.current = value;
    setItems(value);
  }, []);

  const toast = useCallback((message: string, tone: Toast["tone"] = "info") => {
    const id = ++toastSeq.current;
    setToasts((current) => [...current.slice(-3), { id, message, tone }]);
    setTimeout(() => setToasts((current) => current.filter((entry) => entry.id !== id)), tone === "error" ? 9000 : 5000);
  }, []);

  const upsertSession = useCallback((session: SessionSummary) => {
    setSessions((current) => {
      const rest = current.filter((entry) => entry.id !== session.id);
      return [session, ...rest].sort((a, b) => b.updatedAt - a.updatedAt);
    });
  }, []);

  const refreshSessions = useCallback(
    async (target = cwd) => {
      try {
        const data = await api.sessions(target);
        setSessions(data.sessions);
      } catch {
        // A refresh failure should never break the chat.
      }
    },
    [cwd],
  );

  const refreshProjects = useCallback(async () => {
    try {
      const data = await api.projects();
      setBoot((current) => (current ? { ...current, projects: data.projects } : current));
    } catch {
      // ignore
    }
  }, []);

  /* ------------------------------------------------------------- bootstrap */

  useEffect(() => {
    let cancelled = false;
    api
      .bootstrap()
      .then((data) => {
        if (cancelled) return;
        setBoot(data);
        setCwd(data.cwd);
        setSessions(data.sessions);
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /* ------------------------------------------------------------- streaming */

  const handleServerMessage = useCallback(
    (sessionId: string, message: ServerMessage) => {
      switch (message.kind) {
        case "booting":
          setBooting(true);
          break;
        case "ready": {
          setBooting(false);
          setState(message.state);
          setStreaming(message.state.isStreaming);
          upsertSession(message.session);
          readyRef.current.get(sessionId)?.();
          readyRef.current.delete(sessionId);
          break;
        }
        case "state":
          setState(message.state);
          setStreaming(message.state.isStreaming);
          break;
        case "session":
          upsertSession(message.session);
          break;
        case "event": {
          const result = reduceEvent(itemsRef.current, message.event);
          setItemsSafe(result.items);
          if (result.running !== undefined) setStreaming(result.running);
          if (result.notice) toast(result.notice.text, result.notice.tone === "warn" ? "warning" : result.notice.tone);
          break;
        }
        case "extension_ui": {
          const request = message.request;
          if (request.method === "notify") {
            toast(request.message, request.notifyType === "error" ? "error" : request.notifyType === "warning" ? "warning" : "info");
          } else if (request.method === "setStatus") {
            setStatusText(request.statusText);
          } else if (request.method === "setTitle") {
            document.title = request.title;
          } else if (request.method === "set_editor_text") {
            setDraft(request.text);
          } else if (request.method !== "setWidget") {
            setExtensionRequest(request);
          }
          break;
        }
        case "host_log":
          break;
        case "exit":
          setBooting(false);
          setStreaming(false);
          if (message.code !== 0 && message.code !== null) {
            toast(`The agent stopped unexpectedly (exit ${message.code}).`, "error");
          }
          void refreshSessions();
          break;
        case "error":
          setBooting(false);
          toast(message.message, "error");
          break;
        default:
          break;
      }
    },
    [refreshSessions, setItemsSafe, toast, upsertSession],
  );

  const closeStream = useCallback(() => {
    streamRef.current?.();
    streamRef.current = null;
  }, []);

  /** Attach to a session: replay history, then follow its event stream. */
  const openSession = useCallback(
    async (sessionId: string, targetCwd = cwd, opts: { keepItems?: boolean } = {}): Promise<void> => {
      closeStream();
      activeIdRef.current = sessionId;
      setActiveId(sessionId);
      if (!opts.keepItems) setItemsSafe([]);
      setState(null);
      setStreaming(false);
      setBooting(true);
      stickRef.current = true;
      setShowJump(false);

      api
        .messages(sessionId, targetCwd)
        .then((data) => {
          if (itemsRef.current.length === 0) setItemsSafe(historyToItems(data.messages));
        })
        .catch(() => undefined);

      const ready = new Promise<void>((resolve) => readyRef.current.set(sessionId, resolve));
      streamRef.current = subscribe(
        sessionId,
        targetCwd,
        (message) => handleServerMessage(sessionId, message),
        () => {
          setBooting(false);
          setStreaming(false);
        },
      );
      return ready;
    },
    [closeStream, cwd, handleServerMessage, setItemsSafe],
  );

  useEffect(() => () => closeStream(), [closeStream]);

  /* ------------------------------------------------------------- scrolling */

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    if (stickRef.current) element.scrollTop = element.scrollHeight;
  }, [items, booting]);

  const onScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    stickRef.current = distance < 90;
    setShowJump(distance > 160);
  };

  const jumpToLatest = () => {
    const element = scrollRef.current;
    if (!element) return;
    stickRef.current = true;
    element.scrollTop = element.scrollHeight;
    setShowJump(false);
  };

  /* ------------------------------------------------------------- actions */

  const resetChat = useCallback(() => {
    closeStream();
    activeIdRef.current = null;
    setActiveId(null);
    setItemsSafe([]);
    setState(null);
    setStreaming(false);
    setBooting(false);
    setDraft("");
    setSidebarOpen(false);
    document.title = "Freepi";
  }, [closeStream, setItemsSafe]);

  /** Moves model/effort picks made on the home screen onto the session just created. */
  const applyPending = useCallback(
    async (id: string) => {
      if (pendingModel) {
        try {
          const result = await api.setModel(id, cwd, pendingModel.provider, pendingModel.id);
          if (result.state) setState(result.state);
        } catch (error) {
          toast(error instanceof Error ? error.message : String(error), "error");
        }
        setPendingModel(null);
      }
      if (pendingThinking) {
        try {
          const result = await api.setThinking(id, cwd, pendingThinking);
          if (result.state) setState(result.state);
        } catch (error) {
          toast(error instanceof Error ? error.message : String(error), "error");
        }
        setPendingThinking(null);
      }
    },
    [cwd, pendingModel, pendingThinking, toast],
  );

  /** The open chat's id, creating and attaching a new session on first send. */
  const ensureSession = useCallback(async (): Promise<string> => {
    const existing = activeIdRef.current;
    if (existing) return existing;
    if (!createRef.current) {
      createRef.current = (async () => {
        setBooting(true);
        const created = await api.createSession(cwd);
        upsertSession(created.session);
        await openSession(created.session.id, cwd, { keepItems: true });
        await applyPending(created.session.id);
        return created.session.id;
      })().finally(() => {
        createRef.current = null;
      });
    }
    return createRef.current;
  }, [applyPending, cwd, openSession, upsertSession]);

  const send = useCallback(
    async (text: string, images: Attachment[]) => {
      stickRef.current = true;
      setItemsSafe((current) => [...current, { kind: "user", id: nextId("user"), text, images, at: Date.now() }]);
      try {
        const id = await ensureSession();
        setStreaming(true);
        await api.send(id, cwd, text, images);
      } catch (error) {
        setStreaming(false);
        setBooting(false);
        toast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [cwd, ensureSession, setItemsSafe, toast],
  );

  const stop = useCallback(() => {
    if (!activeId) return;
    void api.abort(activeId).catch(() => undefined);
  }, [activeId]);

  const changeModel = useCallback(
    (provider: string, id: string) => {
      if (!activeId) {
        setPendingModel({ provider, id });
        return;
      }
      void api
        .setModel(activeId, cwd, provider, id)
        .then((result) => {
          if (result.state) setState(result.state);
        })
        .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), "error"));
    },
    [activeId, cwd, toast],
  );

  const changeThinking = useCallback(
    (level: string) => {
      if (!activeId) {
        setPendingThinking(level);
        return;
      }
      setState((current) => (current ? { ...current, thinkingLevel: level } : current));
      void api
        .setThinking(activeId, cwd, level)
        .then((result) => {
          if (result.state) setState(result.state);
        })
        .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), "error"));
    },
    [activeId, cwd, toast],
  );

  const compact = useCallback(() => {
    if (!activeId) return;
    setMenuOpen(false);
    toast("Compacting the conversation…");
    void api.compact(activeId, cwd).catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), "error"));
  }, [activeId, cwd, toast]);

  const renameSession = useCallback(
    async (id: string, name: string) => {
      try {
        await api.rename(id, cwd, name);
        setSessions((current) => current.map((session) => (session.id === id ? { ...session, name, title: name } : session)));
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [cwd, toast],
  );

  const deleteSession = useCallback(
    async (session: SessionSummary) => {
      setPendingDelete(null);
      try {
        await api.remove(session.id, cwd);
        setSessions((current) => current.filter((entry) => entry.id !== session.id));
        if (activeId === session.id) resetChat();
        void refreshProjects();
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [activeId, cwd, refreshProjects, resetChat, toast],
  );

  const switchProject = useCallback(
    (nextCwd: string) => {
      resetChat();
      setCwd(nextCwd);
      void refreshSessions(nextCwd);
      void refreshProjects();
    },
    [refreshProjects, refreshSessions, resetChat],
  );

  const respondToExtension = useCallback(
    (response: { value?: string; confirmed?: boolean; cancelled?: boolean }) => {
      const request = extensionRequest;
      setExtensionRequest(null);
      if (!request || !activeId) return;
      void api.extensionUi(activeId, { id: request.id, ...response }).catch(() => undefined);
    },
    [activeId, extensionRequest],
  );

  /** Narrow screens show the chat list as an overlay; wide ones hide it from the layout. */
  const toggleSidebar = useCallback(() => {
    if (window.matchMedia("(max-width: 860px)").matches) {
      setSidebarOpen((open) => !open);
      return;
    }
    setSidebarCollapsed((collapsed) => {
      const next = !collapsed;
      try {
        localStorage.setItem("freepi.sidebar", next ? "collapsed" : "open");
      } catch {
        // Storage can be blocked (private windows); the toggle still works for this tab.
      }
      return next;
    });
  }, []);

  /* ------------------------------------------------------------- shortcuts */

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const meta = event.metaKey || event.ctrlKey;
      if (meta && event.key.toLowerCase() === "k") {
        event.preventDefault();
        resetChat();
      } else if (meta && event.key.toLowerCase() === "b") {
        event.preventDefault();
        toggleSidebar();
      } else if (event.key === "Escape" && streaming) {
        stop();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [resetChat, stop, streaming, toggleSidebar]);

  /* ------------------------------------------------------------- render */

  const activeSession = useMemo(() => sessions.find((session) => session.id === activeId), [sessions, activeId]);
  const firstPrompt = useMemo(() => {
    const first = items.find((item): item is Extract<ChatItem, { kind: "user" }> => item.kind === "user");
    return first?.text.slice(0, 70) ?? "New chat";
  }, [items]);
  const title = activeSession?.title ?? firstPrompt;

  useEffect(() => {
    document.title = activeId ? `${title} · Freepi` : "Freepi";
  }, [activeId, title]);

  const status = useMemo(() => {
    if (!boot) return { label: "Connecting…", tone: "busy" as const };
    if (!boot.signedIn) return { label: "Not signed in", tone: "offline" as const };
    if (streaming) return { label: statusText ?? "Working", tone: "busy" as const };
    if (booting) return { label: "Starting agent…", tone: "busy" as const };
    return { label: activeId ? "Connected" : "Ready", tone: "ready" as const };
  }, [activeId, boot, booting, statusText, streaming]);

  if (loadError) {
    return (
      <div className="signin">
        <div className="signin-card">
          <span className="empty-mark">
            <Logo />
          </span>
          <h2>Cannot reach the local server</h2>
          <p>{loadError}</p>
          <button type="button" className="btn primary" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      </div>
    );
  }

  if (!boot) {
    return (
      <div className="signin">
        <div className="signin-card">
          <span className="empty-mark">
            <Logo />
          </span>
          <h2>Starting Freepi…</h2>
        </div>
      </div>
    );
  }

  if (!boot.signedIn) {
    return (
      <div className="signin">
        <div className="signin-card">
          <span className="empty-mark">
            <Logo />
          </span>
          <h2>Sign in to Freepi</h2>
          <p>{boot.authError ? boot.authError : "The web UI uses the sign-in stored by the terminal CLI."}</p>
          <div className="command">
            <code>npx -y free-pi-cli@latest</code>
            <button
              type="button"
              className="icon-btn"
              title="Copy command"
              onClick={() => void copyText("npx -y free-pi-cli@latest")}
            >
              Copy
            </button>
          </div>
          <p>Sign in once in a terminal, then come back and check again.</p>
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              void api
                .bootstrap(cwd || undefined)
                .then((data) => {
                  setBoot(data);
                  setCwd(data.cwd);
                  setSessions(data.sessions);
                })
                .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), "error"));
            }}
          >
            Check again
          </button>
        </div>
      </div>
    );
  }

  const hasConversation = items.length > 0 || booting;

  return (
    <div className={`app${sidebarOpen ? " sidebar-open" : ""}${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      <Sidebar
        sessions={sessions}
        activeId={activeId ?? undefined}
        cwd={cwd}
        projects={boot.projects}
        status={status}
        onNew={resetChat}
        onSelect={(id) => {
          setSidebarOpen(false);
          void openSession(id);
        }}
        onRename={(id, name) => void renameSession(id, name)}
        onDelete={(id) => {
          const session = sessions.find((entry) => entry.id === id);
          if (session) setPendingDelete(session);
        }}
        onSwitchProject={switchProject}
        onCollapse={toggleSidebar}
      />

      {sidebarOpen ? (
        <button type="button" className="sidebar-backdrop" aria-label="Close the chat list" onClick={() => setSidebarOpen(false)} />
      ) : null}

      <main className="main">
        <header className="topbar">
          <button
            type="button"
            className="icon-btn sidebar-toggle"
            onClick={toggleSidebar}
            aria-label="Toggle the chat list"
            aria-expanded={!sidebarCollapsed || sidebarOpen}
            title="Toggle the chat list (⌘B)"
          >
            <SidebarIcon size={16} />
          </button>
          <div className="topbar-title">
            <h1>{activeId ? title : "New chat"}</h1>
            <span className="topbar-sub">
              {basename(cwd)} ·{" "}
              {boot.models.find((model) => model.id === (state?.model?.id ?? pendingModel?.id ?? boot.model))?.name ??
                state?.model?.name ??
                state?.model?.id ??
                boot.model ??
                "default model"}
            </span>
          </div>
          <div className="topbar-spacer" />
          <button
            type="button"
            className={`chip panel-toggle${panel ? " accent" : ""}`}
            onClick={() => setPanel((current) => (current ? null : lastPanelRef.current))}
            aria-pressed={panel !== null}
            title={panel ? "Hide the workspace panel" : "Show files and the terminal"}
          >
            <PanelIcon size={14} />
            <span className="chip-label">{panel === "terminal" ? "Terminal" : panel === "files" ? "Files" : "Panel"}</span>
          </button>
          {activeId ? (
            <>
              <button
                type="button"
                className="chip"
                ref={menuButton}
                onClick={() => setMenuOpen((open) => !open)}
                aria-label="Chat actions"
              >
                <span className="chip-label">Actions</span>
                <ChevronDownIcon size={12} />
              </button>
              {menuOpen ? (
                <Popover anchor={menuButton} onClose={() => setMenuOpen(false)} width={220} align="end">
                  <button
                    type="button"
                    className="menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      const session = sessions.find((entry) => entry.id === activeId);
                      if (session) setPendingRename(session);
                    }}
                  >
                    Rename chat
                  </button>
                  <button type="button" className="menu-item" onClick={compact}>
                    Compact context
                  </button>
                  <button
                    type="button"
                    className="menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      const text = items
                        .map((item) =>
                          item.kind === "user"
                            ? `## You\n\n${item.text}`
                            : item.kind === "assistant"
                              ? `## Freepi\n\n${item.blocks.map((block) => (block.type === "text" ? block.text : block.type === "tool" ? `\`${block.name}\`` : "")).join("\n\n")}`
                              : "",
                        )
                        .join("\n\n");
                      void copyText(text).then((ok) => toast(ok ? "Conversation copied." : "Could not copy.", ok ? "info" : "error"));
                    }}
                  >
                    Copy conversation
                  </button>
                  <button
                    type="button"
                    className="menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      const session = sessions.find((entry) => entry.id === activeId);
                      if (session) setPendingDelete(session);
                    }}
                  >
                    Delete chat
                  </button>
                </Popover>
              ) : null}
            </>
          ) : null}
        </header>

        <div className="workspace">
          <div className="chat-column">
            <div className="chat-area">
              <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
                {hasConversation ? (
                  <div className="chat-inner">
                    <Transcript items={items} />
                    {items.length === 0 && booting ? (
                      <div className="msg-meta">
                        <span className="spinner" /> starting the agent in {basename(cwd)}…
                      </div>
                    ) : null}
                    {items[items.length - 1]?.kind === "user" && (booting || streaming) ? (
                      <div className="msg-meta">
                        <span className="spinner" /> {booting ? "starting the agent…" : "thinking…"}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="empty-state">
                    <span className="empty-mark">
                      <Logo />
                    </span>
                    <h2>What should we build?</h2>
                    <p>
                      Freepi can read and edit files, run commands and tests, and search the web — right here in{" "}
                      <strong>{basename(cwd)}</strong>.
                    </p>
                    <div className="suggestions">
                      {SUGGESTIONS.map((suggestion) => (
                        <button
                          key={suggestion.title}
                          type="button"
                          className="suggestion"
                          onClick={() => setDraft(suggestion.prompt)}
                        >
                          <strong>{suggestion.title}</strong>
                          {suggestion.prompt}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {showJump ? (
                <button type="button" className="jump-btn" onClick={jumpToLatest}>
                  <ArrowUpIcon size={13} style={{ transform: "rotate(180deg)" }} />
                  Jump to latest
                </button>
              ) : null}
            </div>

            <Composer
              value={draft}
              onChange={setDraft}
              onSend={(text, images) => void send(text, images)}
              onStop={stop}
              streaming={streaming}
              booting={booting}
              models={boot.models}
              state={state}
              defaultModel={boot.model}
              pendingModel={pendingModel}
              pendingThinking={pendingThinking}
              onModelChange={changeModel}
              onThinkingChange={changeThinking}
              placeholder={activeId ? "Reply, or ask for the next change…" : `Ask Freepi to build something in ${basename(cwd)}…`}
            />
          </div>
          {panel ? (
            <SidePanel
              cwd={cwd}
              tab={panel}
              onTab={setPanel}
              onClose={() => setPanel(null)}
              onToast={toast}
            />
          ) : null}
        </div>

      </main>

      <Toasts toasts={toasts} onDismiss={(id) => setToasts((current) => current.filter((entry) => entry.id !== id))} />

      {pendingDelete ? (
        <ConfirmDialog
          title="Delete this chat?"
          message={`"${pendingDelete.title}" and its transcript will be removed from this computer. This cannot be undone.`}
          confirmLabel="Delete"
          danger
          onConfirm={() => void deleteSession(pendingDelete)}
          onCancel={() => setPendingDelete(null)}
        />
      ) : null}

      {pendingRename ? (
        <PromptDialog
          title="Rename chat"
          label="A name makes this chat easier to find later."
          initial={pendingRename.name ?? pendingRename.title}
          confirmLabel="Rename"
          onCancel={() => setPendingRename(null)}
          onSubmit={(name) => {
            void renameSession(pendingRename.id, name);
            setPendingRename(null);
          }}
        />
      ) : null}

      {extensionRequest ? <ExtensionDialog request={extensionRequest} onRespond={respondToExtension} /> : null}
    </div>
  );
}
