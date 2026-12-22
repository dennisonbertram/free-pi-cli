// Workspace browser for the right-hand panel: folder list, breadcrumbs and a
// read-only preview. Paths are always workspace-relative; the server refuses
// anything that resolves outside the project.
import { useCallback, useEffect, useState } from "react";
import { api, type DirectoryListing, type FileContent } from "../lib/api";
import { copyText, formatBytes } from "../lib/format";
import { ArrowLeftIcon, ChevronRightIcon, CopyIcon, FileIcon, FolderIcon, RefreshIcon } from "./Icons";

interface FilesPanelProps {
  cwd: string;
  onToast: (message: string, tone?: "info" | "error") => void;
}

export function FilesPanel({ cwd, onToast }: FilesPanelProps) {
  const [path, setPath] = useState("");
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [file, setFile] = useState<FileContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    async (next: string) => {
      setLoading(true);
      setError(null);
      try {
        setListing(await api.files(cwd, next));
        setPath(next);
        setFile(null);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setLoading(false);
      }
    },
    [cwd],
  );

  useEffect(() => {
    setPath("");
    setFile(null);
    void load("");
  }, [cwd, load]);

  const openFile = useCallback(
    async (target: string) => {
      setLoading(true);
      setError(null);
      try {
        setFile(await api.fileContent(cwd, target));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setLoading(false);
      }
    },
    [cwd],
  );

  const copy = (text: string, label: string) => {
    void copyText(text).then((ok) => onToast(ok ? `${label} copied.` : "Could not copy.", ok ? "info" : "error"));
  };

  const segments = path ? path.split("/") : [];
  const rootName = listing?.root.split(/[\\/]/).filter(Boolean).pop() ?? "workspace";

  return (
    <div className="panel-body files-panel">
      <div className="panel-toolbar">
        {file ? (
          <button type="button" className="icon-btn" onClick={() => setFile(null)} aria-label="Back to the folder">
            <ArrowLeftIcon size={15} />
          </button>
        ) : null}
        <nav className="crumbs" aria-label="Folder path">
          <button type="button" className="crumb" onClick={() => void load("")} title={listing?.root}>
            {rootName}
          </button>
          {segments.map((segment, index) => {
            const target = segments.slice(0, index + 1).join("/");
            return (
              <span key={target} className="crumb-wrap">
                <ChevronRightIcon size={12} />
                <button type="button" className="crumb" onClick={() => void load(target)}>
                  {segment}
                </button>
              </span>
            );
          })}
          {file ? (
            <span className="crumb-wrap">
              <ChevronRightIcon size={12} />
              <span className="crumb current">{file.path.split("/").pop()}</span>
            </span>
          ) : null}
        </nav>
        <button
          type="button"
          className="icon-btn"
          onClick={() => (file ? void openFile(file.path) : void load(path))}
          aria-label="Refresh"
          title="Refresh"
        >
          <RefreshIcon size={15} />
        </button>
      </div>

      {error ? <p className="panel-note error">{error}</p> : null}

      {file ? (
        <div className="file-preview">
          <div className="file-preview-head">
            <span className="file-preview-name">{file.path}</span>
            <span className="file-preview-size">{formatBytes(file.size)}</span>
            <button
              type="button"
              className="icon-btn"
              onClick={() => copy(file.path, "Path")}
              aria-label="Copy path"
              title="Copy path"
            >
              <CopyIcon size={14} />
            </button>
          </div>
          {file.binary ? (
            <p className="panel-note">Binary file — no preview.</p>
          ) : (
            <pre className="file-preview-body">{file.text}</pre>
          )}
          {file.truncated ? <p className="panel-note">Showing the first 512 KB.</p> : null}
        </div>
      ) : (
        <div className="file-list" role="list">
          {listing?.parent !== null && listing?.parent !== undefined ? (
            <button type="button" className="file-row up" onClick={() => void load(listing.parent ?? "")} role="listitem">
              <ArrowLeftIcon size={14} />
              <span className="file-name">..</span>
            </button>
          ) : null}
          {listing?.entries.map((entry) => (
            <button
              key={entry.path}
              type="button"
              className={`file-row${entry.blocked ? " blocked" : ""}`}
              role="listitem"
              title={entry.blocked ? "Outside the project folder" : entry.path}
              onClick={() => {
                if (entry.blocked) {
                  onToast("That link points outside the project folder.", "error");
                  return;
                }
                if (entry.dir) void load(entry.path);
                else void openFile(entry.path);
              }}
            >
              <span className={`file-icon${entry.dir ? " dir" : ""}`}>
                {entry.dir ? <FolderIcon size={15} /> : <FileIcon size={15} />}
              </span>
              <span className="file-name">{entry.name}</span>
              {entry.dir ? null : <span className="file-size">{formatBytes(entry.size)}</span>}
            </button>
          ))}
          {!loading && listing && listing.entries.length === 0 ? <p className="panel-note">This folder is empty.</p> : null}
          {loading && !listing ? <p className="panel-note">Loading…</p> : null}
        </div>
      )}
    </div>
  );
}
