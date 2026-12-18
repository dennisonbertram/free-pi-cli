---
name: multi-agent-workflows
description: Coordinate parallel tasks, isolated git worktrees, and local or multi-CLI MCP setups. Defaults to Freepi built-in subagent, /model, /import, and Herdr; adds optional Claude Squad, local PAL MCP, and CC Switch recipes.
---

# Multi-Agent Workflows

Coordinate parallel agents, worktrees, and local models without leaving Freepi.

## When to use what

| Goal | Use this first | Notes |
| --- | --- | --- |
| Parallel research, planning, edits, or code review in this repo | **Freepi `subagent`** (`scout`, `planner`, `worker`, `reviewer`, `workflow`) or `fusion_plan` | Built in, zero setup, up to 4 parallel sessions. Always start here. |
| Switch models or pull history from Claude Code / Codex / OpenCode | **Freepi `/model`** and **`/import`** | Built in. Never install an external tool just to change models in Freepi. |
| Multiple isolated git branches/worktrees running in separate terminal panes | **Herdr** (built-in pane tracking) or **Claude Squad** (`brew install claude-squad`) | Use only when tasks need separate git worktrees side by side. |
| Ask a local Ollama / vLLM / LM Studio model for a second opinion via MCP | **PAL MCP** (`pal-mcp-server`) via `free-pi-cli mcp` | Local/OSS models only (`CUSTOM_API_URL=http://127.0.0.1:11434/v1`). |
| Sync prompts/MCP configs across *other* external coding CLIs | **CC Switch** (`brew install --cask cc-switch`) | Only when the user explicitly manages multiple non-Freepi CLIs. |

## 1. Freepi built-ins (default)

- **Credit-tier vs free-tier:** `subagent` and `fusion_plan` require credits. When available, fan out independent reads, tests, or module edits with **`subagent`** (roles: `scout`, `planner`, `worker`, `reviewer`, `workflow`) and coordinate with `send_message`. On free-tier sessions where `subagent` is unavailable, work sequentially in the main thread using `todo` checklists, `/undo` shadow checkpoints, and `../long-jobs/SKILL.md`.
- **Long-run & git hygiene:** For multi-hundred-turn runs, write state to a file (`PROGRESS.md` or `todo`), run `/compact` proactively to avoid context bloat, check `git status` and `git branch -vv` before committing, prefer `git worktree add` for parallel branches, and keep progress updates concise in the user's language.
- Connect any MCP server with `free-pi-cli mcp` (or `npx free-pi-cli mcp add`, which writes `~/.free-pi/agent/mcp.json`) and discover tools via `tool_search`.

## 2. Isolated worktree panes with Claude Squad (optional OSS)

Use when the user wants multiple independent branches edited in parallel `tmux` panes:

- On macOS/Linux with Homebrew: `brew install claude-squad` (requires `tmux` and `gh`; never pipe remote install scripts to a shell). On Windows or without `tmux`, use native `git worktree add` across separate terminal tabs.
- Launch a squad using Freepi as the agent command:
  ```bash
  cs -p "npx -y free-pi-cli"
  ```
- Each session gets its own git worktree so parallel edits never collide.

## 3. Local-model second opinions with PAL MCP (optional OSS)

Use only when the user already runs a local OpenAI-compatible server (Ollama, vLLM, LM Studio) and wants `thinkdeep`, `codereview`, or `consensus` tools against that local model:

- Install `uv` (`brew install uv` on macOS/Linux, `winget install astral-sh.uv` on Windows, or `pipx install uv`); never pipe remote install scripts to a shell.
- Register `pal-mcp-server` in `~/.free-pi/agent/mcp.json` using `free-pi-cli mcp` with a pinned tag and `CUSTOM_API_URL` pointed at localhost (e.g. `http://127.0.0.1:11434/v1`). Never store API keys in repo `.pi/mcp.json`.

## 4. Syncing external CLIs with CC Switch (optional OSS)

If the user also maintains other coding CLIs alongside Freepi and asks for a desktop switcher to keep their external configs aligned:

- Install from Homebrew (`brew install --cask cc-switch`) or verified GitHub Releases (`.deb` / `.rpm` / `.msi`).
- Keep Freepi's own auth and `/model` selection inside Freepi — do not hand Freepi credentials to external config switchers.
