<p align="center"><img src="https://freepi.ai/brand/free-pi-cli-lockup.png" alt="Freepi CLI" width="360"></p>

# free-pi-cli

**A free AI coding agent for your terminal.**

Freepi runs the [pi](https://github.com/earendil-works/pi) coding agent with free model access. Ads shown in the terminal and a daily free allowance pay for it, and you never handle a model API key.

## Install and run

```
npx -y free-pi-cli@latest
```

Or install it once and run it by name:

```
npm install -g free-pi-cli
free-pi-cli
```

Requires Node 22.15 or newer (23.8+ on the Current line; `/reverse-engineer-anything` requires Node 22.19+, 24.11+, or 26+). The command is `free-pi-cli`, not `pi`.

### Windows

Freepi runs on Windows 11, on Intel/AMD and on Arm.

- In PowerShell on a fresh Windows, `npx free-pi-cli@latest` can fail with "running scripts is
  disabled on this system". That is PowerShell's default policy blocking npm's `npx.ps1`. Run
  `npx.cmd free-pi-cli@latest`, use Command Prompt, or allow local scripts once with
  `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
- [Git for Windows](https://git-scm.com/download/win) is optional and recommended. With it the
  agent runs shell commands in Git Bash; without it, in PowerShell.

## Usage

```
cd your-project
npx -y free-pi-cli@latest
```

On first run you accept the terms and sign in on freepi.ai (GitHub recommended; Google or email work too). Then describe what you want in plain English, and the agent reads, edits and runs code in the current folder.

For some coding changes, Freepi may run a failing test before it edits your source files. If your project has no tests, it may add a small test file. You can ask it to skip the test.

Run it again the same way and you stay signed in. Common flags: `-c` / `--continue` (or `--resume`) resumes the last session, `--new` starts fresh, `--session <id>` resumes a specific one, `--import [claude|codex|opencode]` brings over a session, `--device-login` uses GitHub device flow instead of a browser, `--redeem <code>` redeems a credit code, and `--ref <code>` / `--src <channel>` record attribution. Settings and your sign-in live in `~/.free-pi/agent`, separate from any existing `~/.pi/agent`.

Useful in-session slash commands include `/usage`, `/model`, `/buy-credits`, `/redeem`, `/dashboard`, `/import`, `/todos`, `/tools`, `/copy-code`, `/rename`, `/remote` (Telegram), `/invite`, `/referrals`, `/feedback`, `/bug`, `/reverse-engineer-anything`, `/update`, `/whats-new`, and `/help`.

In [Herdr](https://herdr.dev), Freepi reports idle/working/blocked in the sidebar and can restore the same session after a Herdr restart (`npx --yes free-pi-cli@latest --session <id>`). That is off outside Herdr, and you can disable it with `FREEPI_HERDR=0` or `"herdr": false` in `~/.free-pi/config.json`.

To sign out, run `npx free-pi-cli logout`. When it can reach the server that issued your sign-in, it ends that sign-in on every device. It then removes the token stored on this computer and prints what it did, including when the sign-out could not be confirmed on the server.

## Why Freepi?

- **Free to start.** Sign in with GitHub and get a daily free allowance. `/usage` shows what is left, and you can buy credits with `/buy-credits` if you want more.
- **Many models.** Pick one with `/model`, including DeepSeek, GPT, Claude, GLM, Kimi, Qwen and others. See the FAQ for the list.
- **Free web search, docs, images, vision, and sites.** The agent can search the web, look up current library docs, generate and inspect images, publish static apps with Freepi Sites, build local HTML artifacts, and (for eligible accounts) generate videos or run subagents and Fusion planning.
- **Bring your sessions with you.** `/import` continues a Claude Code or Codex session in Freepi, or start with `free-pi-cli --import`. It asks before sending anything and removes secrets on your machine first.
- **Extend it.** Add your own MCP servers with `free-pi-cli mcp add`, use bundled skills across Agents, Browsing, Design, Video, Images, and Launch (for example `multi-agent-workflows`, `desktop-and-live-browser`, `ui-design-studio`, `pixel-perfect`, `database-diagrams`, `video-toolkit`, `image-studio`, `launch-kit`, `browser`, `freepi-sites`, `freepi-security-audit`, `long-jobs`, `3d-cad`, `documents-pdf`, `presentations`, and the `ux-*` skills; the full list is in `packages/cli/skills`), and let the agent track multi-step work with a todo list (`/todos`).
- **Invite friends.** `/invite` gives you a link, and referrals earn bonus credits (`/referrals`).

## FAQ

### How is it free?

Ads shown in the terminal and a daily free allowance cover the cost of the models. When you use up the allowance you can wait for the next day or buy credits.

### How do I buy credits over SSH?

Run `/buy-credits` in your session. If a purchase URL appears, open it in a browser on your own device. Keep the link private. After checkout, use `/usage` to check your purchased balance before starting another payment.

### What models are available?

The list changes. Run `/model` to see what you can use right now. Particle-1 is the default; other examples in the catalog include DeepSeek V4 Pro, DeepSeek V4.1 Flash, Claude Haiku 5.5, GPT-6 Luna, GPT-6.1 Terra, GPT-OSS 120B, GLM 5.3 Flash, Kimi K3.1 Pro, MiMo V2.6 Flash, Qwen3.5 35B, Solar Pro 4 and Muse Spark Open. Larger models use your daily allowance faster.

### Where is it available?

Most countries. Freepi is not available in Iran, Cuba, North Korea or Syria because of US sanctions rules. We may also limit the free allowance in some regions.

### Is my data used to train AI?

Freepi may use your sessions to improve and train models. See the privacy policy at https://freepi.ai/privacy for details, and don't use Freepi for code or data you aren't allowed to share.

### Does it read files outside my project?

The agent can read files anywhere your user account can, but it only reads what your request needs. Project settings and extensions in a folder load only after you trust that folder.

## Development

```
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
| `src/*-tool.ts`, `src/web-tools.ts`, `src/fusion.ts` | agent tools (images, docs, usage, todo, web) and Fusion model selection |
| `src/vendor/` | copies of the internal `shared` and `pi-ads` packages |
| `test/` | tests, one file per source module |
| `skills/` | bundled agent skills |

## Links

- Website: https://freepi.ai
- Docs: https://freepi.ai/docs
- Terms: https://freepi.ai/terms
- Privacy: https://freepi.ai/privacy
- Changelog: [CHANGELOG.md](CHANGELOG.md)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). This repo is a one-way mirror of a private monorepo, and the file explains how pull requests flow back.
