<p align="center"><img src="https://freepi.ai/brand/free-pi-cli-lockup.png" alt="free-pi CLI" width="360"></p>

# free-pi-cli

**A free AI coding agent for your terminal.**

free-pi runs the [pi](https://github.com/earendil-works/pi) coding agent with free model access. Ads shown in the terminal and a daily free allowance pay for it, and you never handle a model API key.

## Install and run

```
npx -y free-pi-cli@latest
```

Or install it once and run it by name:

```
npm install -g free-pi-cli
free-pi-cli
```

Requires Node 22.19 or newer. The command is `free-pi-cli`, not `pi`. If the built-in agent suggests `pi --session ...` on exit, run `npx -y free-pi-cli@latest --session <id>` instead (or `free-pi-cli --session <id>` if you installed it globally).

### Windows

free-pi runs on Windows 11, on Intel/AMD and on Arm.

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

For some coding changes, FreePi may run a failing test before it edits your source files. If your project has no tests, it may add a small test file. You can ask it to skip the test.

Run it again the same way and you stay signed in. In a folder with a recent session, `--continue` resumes the last session, `--new` starts fresh, and `--session <id>` resumes a specific one. Settings and your sign-in live in `~/.free-pi/agent`, separate from any existing `~/.pi/agent`.

In [Herdr](https://herdr.dev), free-pi reports idle/working/blocked in the sidebar and can restore the same session after a Herdr restart (`npx --yes free-pi-cli@latest --session <id>`). That is off outside Herdr, and you can disable it with `FREEPI_HERDR=0` or `"herdr": false` in `~/.free-pi/config.json`.

To sign out, run `npx free-pi-cli logout`. When it can reach the server that issued your sign-in, it ends that sign-in on every device. It then removes the token stored on this computer and prints what it did, including when the sign-out could not be confirmed on the server.

## Why free-pi?

- **Free to start.** Sign in with GitHub and get a daily free allowance. `/usage` shows what is left, and you can buy credits with `/buy-credits` if you want more.
- **Many models.** Pick one with `/model`, including DeepSeek, GPT, Claude, GLM, Kimi, Qwen and others. See the FAQ for the list.
- **Free web search and documentation lookup.** The agent can search the web and look up current library documentation. Both count against your allowance.
- **Bring your sessions with you.** `/import` continues a Claude Code or Codex session in free-pi, or start with `free-pi-cli --import`. It asks before sending anything and removes secrets on your machine first.
- **Extend it.** Add your own MCP servers with `free-pi-cli mcp add`, use bundled skills, and let the agent track multi-step work with a todo list (`/todos`).
- **Invite friends.** `/invite` gives you a link, and referrals earn bonus credits (`/referrals`).

## FAQ

### How is it free?

Ads shown in the terminal and a daily free allowance cover the cost of the models. When you use up the allowance you can wait for the next day or buy credits.

### What models are available?

The list changes. Run `/model` to see what you can use right now. Examples at the time of writing: DeepSeek V4 Flash, DeepSeek V4 Pro, DeepSeek V4.1 Flash, Claude Haiku 5.5, GPT-6 Luna, GPT-6.1 Terra, GPT-OSS 120B, GLM 5.3 Flash, Kimi K3.1 Pro, MiMo V2.6 Flash, Qwen3.5 35B, Solar Pro 4 and Muse Spark Open. Larger models use your daily allowance faster.

### Where is it available?

Most countries. free-pi is not available in Iran, Cuba, North Korea or Syria because of US sanctions rules. We may also limit the free allowance in some regions.

### Is my data used to train AI?

free-pi may use your sessions to improve and train models. See the privacy policy at https://freepi.ai/privacy for details, and don't use free-pi for code or data you aren't allowed to share.

### Does it read files outside my project?

The agent can read files anywhere your user account can, but it only reads what your request needs. Project settings and extensions in a folder load only after you trust that folder.

## Development

```
bun install
bun test          # runs against an in-process stub server; no real network or pi TUI
bun run typecheck
bun run build
```

`FREEPI_BASE_URL` overrides the backend base URL (default `https://api.freepi.ai`), for pointing at a local dev server. `FREEPI_HERDR=0` turns off Herdr pane status reports.

## Repo map

| Path | Purpose |
|---|---|
| `src/index.ts`, `src/main.ts` | bin entry and top-level wiring |
| `src/run.ts` | orchestration: consent, login, token check, launch |
| `src/auth-flow.ts`, `src/credentials.ts` | sign-in clients; token storage (mode 0600) |
| `src/consent.ts` | consent screen text and parsing |
| `src/pi-launch.ts`, `src/provider.ts` | pi SDK integration: registers the free-pi provider and launches the TUI |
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
