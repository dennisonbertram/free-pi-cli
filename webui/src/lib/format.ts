// Small formatting helpers shared by the chat components.

export function timeAgo(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function clockTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export function groupLabel(timestamp: number, now = Date.now()): string {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const day = 86_400_000;
  if (timestamp >= startOfToday.getTime()) return "Today";
  if (timestamp >= startOfToday.getTime() - day) return "Yesterday";
  if (timestamp >= startOfToday.getTime() - 7 * day) return "Previous 7 days";
  if (timestamp >= startOfToday.getTime() - 30 * day) return "Previous 30 days";
  return "Older";
}

function shorten(value: string, max = 90): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** One-line hint of what a tool call is doing, for the collapsed card. */
export function toolSummary(name: string, args: unknown): string {
  const value = (args ?? {}) as Record<string, unknown>;
  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const found = value[key];
      if (typeof found === "string" && found.trim()) return found;
    }
    return undefined;
  };
  switch (name) {
    case "bash":
    case "shell":
    case "powershell":
      return shorten(pick("command") ?? "");
    case "read":
    case "write":
    case "edit":
    case "ls":
      return shorten(pick("path", "file_path", "filePath", "file") ?? "");
    case "grep":
      return shorten([pick("pattern"), pick("path")].filter(Boolean).join("  ") || "");
    case "find":
      return shorten([pick("pattern"), pick("path")].filter(Boolean).join("  ") || "");
    case "web_search":
      return shorten(pick("query") ?? "");
    case "docs_lookup":
      return shorten([pick("library"), pick("topic")].filter(Boolean).join("  ") || "");
    case "todo":
      return shorten(pick("task", "title", "action") ?? "");
    case "generate_image":
      return shorten(pick("prompt") ?? "");
    case "look_at_image":
      return shorten(pick("path", "question") ?? "");
    case "create_artifact":
      return shorten(pick("title", "name") ?? "");
    case "create_website":
      return shorten(pick("title", "name") ?? "");
    case "task":
    case "subagent":
      return shorten(pick("description", "prompt", "task") ?? "");
    default: {
      const json = JSON.stringify(value);
      return json === "{}" ? "" : shorten(json, 80);
    }
  }
}

export function toolLabel(name: string): string {
  const labels: Record<string, string> = {
    bash: "Terminal",
    shell: "Terminal",
    powershell: "PowerShell",
    read: "Read file",
    write: "Write file",
    edit: "Edit file",
    grep: "Search",
    find: "Find files",
    ls: "List files",
    web_search: "Web search",
    docs_lookup: "Docs",
    todo: "Todos",
    generate_image: "Image",
    look_at_image: "Vision",
    create_artifact: "Artifact",
    create_website: "Website",
    task: "Subagent",
    subagent: "Subagent",
    skill: "Skill",
  };
  return labels[name] ?? name;
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || Number.isNaN(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 60_000)}m`;
}

export function formatTokens(count: number | undefined): string {
  if (!count) return "0";
  if (count < 1000) return String(count);
  return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

export function basename(path: string): string {
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}
