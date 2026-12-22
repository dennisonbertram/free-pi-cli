<p align="center"><img src="https://freepi.ai/brand/free-pi-cli-lockup.png" alt="Freepi CLI" width="360"></p>

# free-pi-cli

**A free AI coding agent for your terminal — zero setup, no API key, no credit card.**

Freepi is a coding agent with free hosted model access. Signed-in CLI users get **unlimited free DeepSeek V4.1 Flash** (limited time), and other models draw on a daily free allowance. Ads shown in the terminal and free-tier session data pay for inference, so you never configure a model API key.

## Install and run

Requires **Node 22.15 or newer** (23.8+ on the Current line; `/reverse-engineer-anything` requires Node 22.19+, 24.11+, or 26+). The command is `free-pi-cli`.

### macOS & Linux

Run directly with zero install:

```bash
cd your-project
npx -y free-pi-cli@latest
```

Or install globally once and run it by name:

```bash
npm install -g free-pi-cli
free-pi-cli
```

### Windows (Windows 11 — Intel/AMD and Arm)

**Command Prompt or Git Bash (recommended):**

```cmd
cd your-project
npx -y free-pi-cli@latest
```

**PowerShell:**

```powershell
cd your-project
npx.cmd -y free-pi-cli@latest
```

- On a fresh Windows machine, PowerShell's default execution policy can block npm's `npx.ps1` with `"running scripts is disabled on this system"`. Use `npx.cmd -y free-pi-cli@latest`, run from Command Prompt, or allow local scripts once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
- [Git for Windows](https://git-scm.com/download/win) is optional and recommended. With it, the agent runs shell commands in Git Bash; without it, in PowerShell.

## Quickstart workflows

On first run, accept the terms and sign in on [freepi.ai](https://freepi.ai) (GitHub recommended; Google or email work too). Then describe what you want in plain English — Freepi reads, edits, and runs commands in the current folder.

### 1. Fix a bug (with a regression test)

```bash
cd your-project
npx -y free-pi-cli@latest
```

```text
> Checkout fails with "TypeError: Cannot read properties of undefined" when cart.discounts is empty.
  Reproduce it with a failing test first, fix the bug, and run the test suite.
```

For coding changes, Freepi may run a failing test before editing source files (or add a small test file if your project has none). You can always ask it to skip the test.

### 2. Scaffold an app or feature

```bash
mkdir invoice-api && cd invoice-api
npx -y free-pi-cli@latest
```

```text
> Scaffold a TypeScript REST API for invoices with GET/POST /invoices, input validation,
  unit tests, and a README showing how to run it locally.
```

### 3. Run tests and fix failures

```bash
cd your-project
npx -y free-pi-cli@latest
```

```text
> Run the test suite, explain every failing test, fix the underlying bugs without weakening
  assertions, and re-run until green.
```

### 4. Bring over an existing session

Already mid-task in Claude Code, Codex, or OpenCode?

```bash
npx -y free-pi-cli@latest --import claude
npx -y free-pi-cli@latest --import codex
npx -y free-pi-cli@latest --import opencode
```

Freepi strips secrets on your machine and asks before sending the summary.

## Web UI

Prefer a browser? `free-cli-pi-webui` serves the same agent as a local web app:
a session sidebar, a streaming transcript, a file browser and a real terminal in
one window. It reads the sessions the CLI already wrote and the same
`~/.free-pi/agent` state, so a chat started in the terminal shows up in the
browser, and a chat started in the browser can be resumed from the terminal.

### Start it

Sign in once with the terminal CLI. The web UI reuses that token and has no
login form of its own.

```bash
npx -y free-pi-cli@latest                          # once: sign in with GitHub
npx -y --package free-pi-cli free-cli-pi-webui     # start the web UI
```

Install it instead if you would rather run it by name. `free-cli-pi-webui`
ships in the `free-pi-cli` package:

```bash
npm install -g free-pi-cli
free-cli-pi-webui
```

It prints the address it is serving (`http://127.0.0.1:4317`) and opens your
browser. It binds to loopback only, so nothing is exposed to your network
unless you ask for it.

| Flag | Default | Meaning |
|---|---|---|
| `--port <n>` | `4317` | Port to listen on (`0` picks any free port; if the port is busy the next free one is used) |
| `--host <addr>` | `127.0.0.1` | Interface to bind |
| `--cwd <dir>` | current directory | Project folder the agent works in |
| `--no-open` | opens a browser | Do not launch a browser |
| `--help`, `--version` | | Usage and version |

### The window

- **Sidebar.** Every chat in the project, grouped by day, with message counts
  and search. Rename with the pencil, delete with the trash icon, or start a new
  chat from the button (or <kbd>⌘K</kbd> / <kbd>Ctrl</kbd>+<kbd>K</kbd>). The
  project switcher under the search box moves between folders you have opened
  before. Collapse the sidebar with the panel button in its header (or
  <kbd>⌘B</kbd>); the chat then uses the full width, and the button that brings
  it back sits at the left of the top bar. Your choice is remembered per
  browser.
- **Chat.** Streaming markdown, syntax-highlighted code with copy buttons,
  collapsible tool cards showing the arguments and output of every read, write
  and command, and thinking blocks you can expand. A stop button (or
  <kbd>Esc</kbd>) interrupts a running turn.
- **Composer.** Model and thinking level for the open session, pasted images
  attached to the message, <kbd>Enter</kbd> to send and <kbd>Shift</kbd>+<kbd>Enter</kbd>
  for a new line.
- **Top bar.** Session title, the model actually in use, and an **Actions** menu
  with compact-context, copy-conversation, rename and delete.

### Files panel

The **Files** chip in the top-right opens a side panel next to the chat. Browse
the project folder, step into subfolders, and preview a file without leaving the
page: size and modified time, the full text up to 512 KB, a copy-path button,
and a refresh. Binary files are flagged instead of rendered. Paths are confined
to the project folder — `..` segments and symlinks that point outside it are
refused.

### Terminal panel

The same panel has a **Terminal** tab with a real shell in the project folder,
rendered with xterm.js over a pseudo terminal, so colours, line editing, tab
completion and job control all work. Use it for the commands the agent should
not run for you: `git status`, a test watcher, a dev server.

- Each browser tab gets its own shell; closing the panel ends it.
- **Copy logs** copies the selection, or the whole scrollback when nothing is
  selected.
- Clear and restart sit next to it. Restart also picks up a new panel width,
  which the terminal suggests with a **Fit shell** chip after you resize.

### Keyboard

| Key | Action |
|---|---|
| <kbd>⌘K</kbd> / <kbd>Ctrl</kbd>+<kbd>K</kbd> | New chat |
| <kbd>⌘B</kbd> / <kbd>Ctrl</kbd>+<kbd>B</kbd> | Collapse or show the sidebar (an overlay on narrow screens) |
| <kbd>Esc</kbd> | Stop the running turn |
| <kbd>Enter</kbd> / <kbd>Shift</kbd>+<kbd>Enter</kbd> | Send / new line |

### Sessions and state

Chats live in the same session store as the CLI
(`~/.free-pi/agent/sessions/<project>/`), which is why history, titles and
compaction carry over in both directions. The server keeps one agent process per
open chat and stops it after 20 minutes idle; the transcript stays on disk, so
reopening the chat just starts a new process. Sign-in, credentials, project
trust and settings all come from the same `~/.free-pi/agent` directory, so the
web UI shows what the CLI shows.

### Security

- Loopback only by default. `--host 0.0.0.0` exposes the UI — and the terminal
  in it — to your network; only do that behind a trusted network or a VPN.
- State-changing requests are checked for a same-origin `Origin`, and the API
  speaks JSON and server-sent events only.
- The file browser and terminal are rooted at the project folder.

### Troubleshooting

| Symptom | Fix |
|---|---|
| "Sign in to Freepi" | Run `npx -y free-pi-cli@latest` once, in the same environment (same `HOME`) as the web UI |
| Port already in use | `--port 4320`, or `--port 0` to let the OS pick |
| Session list looks empty | Check the project switcher; sessions are per folder |
| Agent restarted on its own | It was idle for 20 minutes — the transcript is intact |
| Shell wraps at the old width | Press **Fit shell** in the terminal toolbar |

### Develop the UI

The React app lives in `webui/` and is served from `dist/webui/`; the server and
the headless agent host are in `src/webui/`.

```bash
bun install
bun run build:webui    # server + agent host + React bundle
bun run typecheck
bun test test/webui.test.ts test/webui-panel.test.ts
```

## Flags & slash commands

Run `npx -y free-pi-cli@latest` again anytime and you stay signed in. Settings and credentials live in `~/.free-pi/agent`.

- **Session flags:** `-c` / `--continue` (or `--resume`) resumes the last session, `--new` starts fresh, `--session <id>` resumes a specific session, `--import [claude|codex|opencode]` imports an external session.
- **Auth & billing flags:** `--device-login` uses GitHub device flow instead of a browser (ideal over SSH), `--redeem <code>` redeems a credit code, `--ref <code>` / `--src <channel>` record attribution.
- **Sign out:** `npx -y free-pi-cli@latest logout` revokes your sign-in on the server when reachable, removes the local token, and reports what it did.
- **In-session slash commands:** `/usage`, `/model`, `/buy-credits`, `/redeem`, `/dashboard`, `/import`, `/todos`, `/tools`, `/copy-code`, `/rename`, `/remote` (Telegram), `/invite`, `/referrals`, `/feedback`, `/bug`, `/reverse-engineer-anything`, `/update`, `/whats-new`, and `/help`.
- **Herdr integration:** In [Herdr](https://herdr.dev), Freepi reports idle/working/blocked in the sidebar and restores the same session after a restart (`npx --yes free-pi-cli@latest --session <id>`). Disable with `FREEPI_HERDR=0` or `"herdr": false` in `~/.free-pi/config.json`.

## Why Freepi?

- **Free to start, no API key.** Sign in with GitHub and start coding immediately. `/usage` shows your remaining daily allowance, and `/buy-credits` lets you top up if you want more.
- **Many models.** Switch anytime with `/model` (Particle-1, DeepSeek V4.1 Flash, DeepSeek V4 Pro, GLM 5.3 Flash, Kimi K3.1 Pro, Qwen, and more).
- **Free web search, docs, images, vision, and sites.** Search the web, fetch current library docs, generate and inspect images, publish static apps with Freepi Sites, build local HTML artifacts, and (for eligible accounts) generate videos or run subagents and Fusion planning.
- **Extensible.** Attach MCP servers with `free-pi-cli mcp add`, track multi-step work with `/todos`, and load specialized skills for your task.
- **Invite friends.** `/invite` gives you a referral link, and referrals earn bonus credits (`/referrals`).

## FAQ

### How is it free?

Ads shown in the terminal and free-tier session data cover the cost of hosted models. Signed-in CLI users get unlimited free DeepSeek V4.1 Flash (limited time), and other models draw on a daily allowance that refills each day. You can also buy optional credits or plans at [freepi.ai/pricing](https://freepi.ai/pricing).

### What models are available?

The catalog changes over time. Run `/model` inside Freepi to see the live list. Larger models use your daily allowance faster.

### Where is it available?

Most countries. Freepi is not available in Iran, Cuba, North Korea, or Syria because of US sanctions rules. We may also limit the free allowance in some regions.

### Is my data used to train AI?

Free-tier sessions may be anonymized (best-effort) and used to improve and train models, and may be licensed or sold. Purchased credits are excluded from training and resale. See the Privacy Policy at https://freepi.ai/privacy for details, and do not use the free tier for secrets or code you are not allowed to share.

### Does it read files outside my project?

The agent can read files anywhere your user account can, but it only reads what your request needs. Project settings and extensions in a folder load only after you trust that folder.

## Development

```bash
bun install
bun test          # runs against an in-process stub server; no real network or pi TUI
bun run typecheck
bun run build     # CLI bundle plus the web UI bundle (dist/webui/)
bun run build:webui
```

Environment variables & config: `FREEPI_BASE_URL` overrides the backend base URL (default `https://api.freepi.ai`); `FREEPI_DEVICE_LOGIN=1` forces device-code login; `FREEPI_NO_AUTO_UPDATE=1` (or `{"autoUpdate": false}` in `~/.free-pi/config.json`) disables self-updates; `FREEPI_NO_GRAVITY_PIXEL=1` disables Gravity's ad-measurement pixel; `FREEPI_HERDR=0` turns off Herdr pane status reports; `FREEPI_REF` / `FREEPI_SRC` set referral/campaign attribution.

## Repo map

| Path | Purpose |
|---|---|
| `src/index.ts`, `src/main.ts` | bin entry and top-level wiring |
| `src/run.ts` | orchestration: consent, login, token check, launch |
| `src/auth-flow.ts`, `src/credentials.ts` | sign-in clients; token storage (mode 0600) |
| `src/consent.ts` | consent screen text and parsing |
| `src/pi-launch.ts`, `src/provider.ts` | pi SDK integration: registers the Freepi provider and launches the TUI |
| `src/webui/` | local web UI: HTTP + SSE server, agent host, static assets |
| `webui/` | React front end served by `free-cli-pi-webui`, plus `logo.svg` (the Freepi mark) |
| `src/*-tool.ts`, `src/web-tools.ts`, `src/fusion.ts` | agent tools (images, docs, usage, todo, web) and Fusion model selection |
| `src/vendor/` | copies of the internal `shared` and `pi-ads` packages |
| `test/` | tests, one file per source module |

## Links

- Website: https://freepi.ai
- Free AI CLI overview: https://freepi.ai/free-ai-cli
- Alternatives & comparisons: https://freepi.ai/alternatives
- Docs: https://freepi.ai/docs
- Pricing: https://freepi.ai/pricing
- Terms: https://freepi.ai/terms
- Privacy: https://freepi.ai/privacy
- Changelog: [CHANGELOG.md](CHANGELOG.md)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). This repo is a one-way mirror of a private monorepo, and the file explains how pull requests flow back.
