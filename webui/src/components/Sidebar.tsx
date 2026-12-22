// Session sidebar: new chat, search, grouped history, rename/delete, project
// switcher and the agent status line.
import { useMemo, useRef, useState } from "react";
import type { ProjectSummary, SessionSummary } from "../lib/api";
import { groupLabel, timeAgo } from "../lib/format";
import {
  ChevronDownIcon,
  FolderIcon,
  Logo,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  SidebarIcon,
  TrashIcon,
} from "./Icons";
import { Popover } from "./Popover";

export interface SidebarProps {
  sessions: SessionSummary[];
  activeId?: string;
  cwd: string;
  projects: ProjectSummary[];
  status: { label: string; tone: "ready" | "busy" | "offline" };
  onNew: () => void;
  onSelect: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onSwitchProject: (cwd: string) => void;
  onCollapse: () => void;
}

export function Sidebar(props: SidebarProps) {
  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [projectMenu, setProjectMenu] = useState(false);
  const [folderDraft, setFolderDraft] = useState("");
  const projectButton = useRef<HTMLButtonElement>(null);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return props.sessions;
    return props.sessions.filter((session) =>
      `${session.title} ${session.preview}`.toLowerCase().includes(needle),
    );
  }, [props.sessions, query]);

  const groups = useMemo(() => {
    const buckets = new Map<string, SessionSummary[]>();
    for (const session of filtered) {
      const label = groupLabel(session.updatedAt);
      const bucket = buckets.get(label);
      if (bucket) bucket.push(session);
      else buckets.set(label, [session]);
    }
    return [...buckets.entries()];
  }, [filtered]);

  const commitRename = (id: string) => {
    const name = draft.trim();
    setRenaming(null);
    if (name) props.onRename(id, name);
  };

  return (
    <aside className="sidebar" aria-label="Chat sessions">
      <div className="sidebar-head">
        <div className="brand">
          <span className="brand-mark">
            <Logo />
          </span>
          <span className="brand-name">Freepi</span>
          <span className="brand-badge">web</span>
          <button
            type="button"
            className="icon-btn sidebar-collapse"
            onClick={props.onCollapse}
            aria-label="Collapse the chat list"
            title="Collapse the chat list (⌘B)"
          >
            <SidebarIcon size={15} />
          </button>
        </div>

        <button type="button" className="new-chat" onClick={props.onNew}>
          <PlusIcon size={15} />
          New chat
          <span className="kbd">⌘K</span>
        </button>

        <div className="search">
          <SearchIcon size={14} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search chats"
            aria-label="Search chats"
            spellCheck={false}
          />
        </div>

        <button
          type="button"
          className="project-switch"
          ref={projectButton}
          onClick={() => setProjectMenu((open) => !open)}
          title={props.cwd}
        >
          <FolderIcon size={14} />
          <span className="path">{props.cwd}</span>
          <ChevronDownIcon size={13} />
        </button>

        {projectMenu ? (
          <Popover anchor={projectButton} onClose={() => setProjectMenu(false)} width={310}>
            <div className="menu-label">Projects</div>
            {props.projects.length === 0 ? <div className="menu-empty">No other folders yet.</div> : null}
            {props.projects.map((project) => (
              <button
                key={project.cwd}
                type="button"
                className={`menu-item${project.cwd === props.cwd ? " active" : ""}`}
                onClick={() => {
                  setProjectMenu(false);
                  props.onSwitchProject(project.cwd);
                }}
                title={project.cwd}
              >
                <FolderIcon size={14} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {project.cwd.split(/[/\\]/).filter(Boolean).slice(-2).join("/") || project.cwd}
                </span>
                <span className="tag">{project.sessionCount}</span>
              </button>
            ))}
            <div className="menu-label">Open another folder</div>
            <div style={{ display: "flex", gap: 6, padding: "0 6px 6px" }}>
              <input
                value={folderDraft}
                onChange={(event) => setFolderDraft(event.target.value)}
                placeholder="/path/to/project"
                spellCheck={false}
                style={{
                  flex: 1,
                  minWidth: 0,
                  padding: "6px 8px",
                  border: "1px solid var(--border-strong)",
                  borderRadius: 8,
                  fontSize: 12.5,
                  fontFamily: "var(--mono)",
                  outline: "none",
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && folderDraft.trim()) {
                    setProjectMenu(false);
                    props.onSwitchProject(folderDraft.trim());
                    setFolderDraft("");
                  }
                }}
              />
              <button
                type="button"
                className="btn"
                style={{ padding: "6px 10px", fontSize: 12.5 }}
                onClick={() => {
                  if (!folderDraft.trim()) return;
                  setProjectMenu(false);
                  props.onSwitchProject(folderDraft.trim());
                  setFolderDraft("");
                }}
              >
                Open
              </button>
            </div>
          </Popover>
        ) : null}
      </div>

      <div className="session-list">
        {groups.length === 0 ? (
          <div className="empty-hint">
            {query ? "No chats match that search." : "No chats yet.\nStart one with New chat."}
          </div>
        ) : (
          groups.map(([label, sessions]) => (
            <div key={label}>
              <div className="session-group-label">{label}</div>
              {sessions.map((session) => {
                const active = session.id === props.activeId;
                return (
                  <div
                    key={session.id}
                    className={`session-row${active ? " active" : ""}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => props.onSelect(session.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") props.onSelect(session.id);
                    }}
                    title={session.name ?? session.preview ?? session.title}
                  >
                    {session.live ? <span className={`live-dot${session.running ? " running" : ""}`} /> : null}
                    <div className="session-row-body">
                      {renaming === session.id ? (
                        <input
                          className="rename-input"
                          autoFocus
                          value={draft}
                          onChange={(event) => setDraft(event.target.value)}
                          onClick={(event) => event.stopPropagation()}
                          onBlur={() => commitRename(session.id)}
                          onKeyDown={(event) => {
                            event.stopPropagation();
                            if (event.key === "Enter") commitRename(session.id);
                            if (event.key === "Escape") setRenaming(null);
                          }}
                        />
                      ) : (
                        <div className="session-title">{session.title}</div>
                      )}
                      {session.preview && session.preview !== session.title ? (
                        <div className="session-preview">{session.preview}</div>
                      ) : null}
                      <div className="session-meta">
                        <span>{timeAgo(session.updatedAt)}</span>
                        {session.messageCount > 0 ? (
                          <span>
                            · {session.messageCount} {session.messageCount === 1 ? "message" : "messages"}
                          </span>
                        ) : null}
                        {session.running ? <span style={{ color: "var(--accent)" }}>· working</span> : null}
                      </div>
                    </div>
                    <div className="session-actions" onClick={(event) => event.stopPropagation()}>
                      <button
                        type="button"
                        className="icon-btn"
                        title="Rename"
                        aria-label="Rename chat"
                        onClick={() => {
                          setRenaming(session.id);
                          setDraft(session.name ?? session.title);
                        }}
                      >
                        <PencilIcon size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn danger"
                        title="Delete"
                        aria-label="Delete chat"
                        onClick={() => props.onDelete(session.id)}
                      >
                        <TrashIcon size={13} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>

      <div className="sidebar-foot">
        <div className="sidebar-foot-row">
          <span
            className={`status-dot${props.status.tone === "offline" ? " offline" : props.status.tone === "busy" ? " busy" : ""}`}
          />
          <span>{props.status.label}</span>
        </div>
      </div>
    </aside>
  );
}
