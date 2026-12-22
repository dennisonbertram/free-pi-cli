// Right-hand panel: workspace files and a shell, side by side with the chat.
import { CloseIcon, FileIcon, TerminalIcon } from "./Icons";
import { FilesPanel } from "./FilesPanel";
import { TerminalPanel } from "./TerminalPanel";

export type PanelTab = "files" | "terminal";

interface SidePanelProps {
  cwd: string;
  tab: PanelTab;
  onTab: (tab: PanelTab) => void;
  onClose: () => void;
  onToast: (message: string, tone?: "info" | "error") => void;
}

export function SidePanel({ cwd, tab, onTab, onClose, onToast }: SidePanelProps) {
  return (
    <aside className="side-panel" aria-label="Workspace panel">
      <div className="panel-head">
        <div className="panel-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "files"}
            className={`panel-tab${tab === "files" ? " active" : ""}`}
            onClick={() => onTab("files")}
          >
            <FileIcon size={14} />
            Files
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "terminal"}
            className={`panel-tab${tab === "terminal" ? " active" : ""}`}
            onClick={() => onTab("terminal")}
          >
            <TerminalIcon size={14} />
            Terminal
          </button>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close the panel" title="Close panel">
          <CloseIcon size={15} />
        </button>
      </div>

      {/* Both panels stay mounted so switching tabs keeps the shell and its scrollback. */}
      <div className="panel-slot" hidden={tab !== "files"}>
        <FilesPanel cwd={cwd} onToast={onToast} />
      </div>
      <div className="panel-slot" hidden={tab !== "terminal"}>
        <TerminalPanel cwd={cwd} active={tab === "terminal"} onToast={onToast} />
      </div>
    </aside>
  );
}
