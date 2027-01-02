<p align="center"><img src="https://freepi.ai/brand/free-pi-cli-lockup.png" alt="Freepi CLI" width="360"></p>

# free-pi-cli

**A free AI coding agent for your terminal — zero setup, no API key, no credit card.**

Freepi is a coding agent with free hosted model access. Signed-in CLI users get **unlimited free Particle-1** (limited time). Particle-1 is the default model, with no daily limit for a limited time. DeepSeek V4.1 Flash has no daily limit either, based on available capacity. Other free models, such as GLM 5.3 Flash, use your daily free credits. Ads shown in the terminal and free-tier session data pay for inference, so you never configure a model API key.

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

## Flags & slash commands

Run `npx -y free-pi-cli@latest` again anytime and you stay signed in. Settings and credentials live in `~/.free-pi/agent`.

- **Session flags:** `-c` / `--continue` (or `--resume`) resumes the last session in this folder (or starts a new one with a one-line notice if there is none), `--new` starts fresh, `--session <id>` resumes a specific session, `--import [claude|codex|opencode]` imports an external session.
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

Ads shown in the terminal and free-tier session data cover the cost of hosted models. Signed-in CLI users get unlimited free Particle-1 (limited time). DeepSeek V4.1 Flash has no daily limit either, based on available capacity. Other free models, such as GLM 5.3 Flash, use a daily allowance that refills each day. You can also buy optional credits or plans at [freepi.ai/pricing](https://freepi.ai/pricing).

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
bun run build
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
| `src/image-omit.ts` | omit refused or unsupported images on every outgoing turn so a refused screenshot cannot loop the session |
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
