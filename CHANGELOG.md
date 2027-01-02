# Changelog

All notable changes to `free-pi-cli`. Format based on [Keep a Changelog](https://keepachangelog.com/).

The short highlights shown in the CLI at startup live in `src/changelog.ts` (bundled into the
build); this file is the fuller human record.

## [0.6.56] - 2027-01-02

### Added
- 3D models: `gearPair(teethA, teethB, { module, width, backlash, helix })` makes two gears that run together, from 6 teeth up, and gives the distance between their middles.
- 3D models: `sweep(profile, path, { twist, scale })` pulls an outline along a smooth path, and `loft(sections, { smooth })` makes a skin through outlines.
- 3D models: `wheel(r, width, { spokes, bore, tread, rim, hub })`, and `radial(body, profile, { count, thick })` for plates repeated around a body.
- 3D models: the check warns when a gear does not reach another gear, and when `round` takes away a part that is too thin.

### Changed
- 3D models: the turning check meets the teeth of gears at a different point each time, so it finds gears that rub or jam between two teeth, or turn at the wrong speed.
- 3D models: a thread no longer switches off the thin-wall and support checks for the rest of the model, and every pair of threaded parts that sits together is tested, also when their threads differ.

### Fixed
- 3D models: a thin `sheet` in `sculpt` keeps the notches of its outline.

### Removed
- 3D models: `rock`, `fins`, and the `wing` and `hand` shapes of `sculpt`, which came with 0.6.55. Use `sculpt` with balls, paths and sheets, or `radial` for plates around a body.

## [0.6.55] - 2027-01-02

### Added
- Guides load by themselves: when your request clearly fits one of Freepi's guides, Freepi loads it before work starts and shows one line, such as "Using guide: Browser game". It skips this in private chats, in shared rooms, with tools off and on your own model key. `/guides off` turns it off.
- `capture_screenshot` can open an HTML file of your project directly, shows WebGL pages such as 3D games, and lists what the page wrote to its console.
- `capture_screenshot` can show lower parts of a page (`scroll`), and says which part of the page the picture shows.
- 3D models: smooth animals, characters and rocks. Limbs and bodies blend into each other, with scales, ridges, plates and wrinkles as real geometry.
- 3D models: webbed wings, hands that hold things or wave, and smooth bodies such as rockets with fins that fit them.
- 3D models: `name-print.3mf` holds the parts laid out on the print bed when they print separately.
- 3D models: materials such as wood, brushed metal and leather, your own pictures as textures, and decals, in the check picture and in `/3d`. The 3D view has studio light, shadows and a slow turn.
- 3D models: click a part in `/3d` to change its color or material. Your choices are saved in `name.look.json` beside the model, so its code stays as it is. Freepi Desktop uses the same file.
- 3D models: the GLB export carries the materials, textures and decals you see in `/3d` to Blender, Unity and browsers.

### Changed
- Every new chat starts on Particle-1, when you open Freepi and when you run `/new`. A model you pick with `/model` is for that chat, and the chat keeps it when you resume it. `--model <id>` and `--timp` still choose the model for the chat you open and for new chats until you quit. A model saved as your default by an older version is no longer used. Your reasoning level is still remembered.
- 3D models: `name.3mf` and `name.stl` show the finished object put together. The STL is one sealed solid.
- 3D models: curves are rounder, checks are faster, and the files and picture are saved before the smallest and largest sizes are tried. The check warns about touching parts that are not grouped.
- 3D models: the check lists every overlap at once, measures joined parts as one object, and keeps the model when the shape library runs out of memory.

### Fixed
- An image that the model or your account can't use no longer makes every later message fail. Freepi leaves it out, says so once and continues the chat.
- When your Freepi version is too old for the server, Freepi stops and shows the update command instead of retrying.
- Phone pictures from `capture_screenshot` are laid out at 390 px, as on a phone. They were laid out at 500 px and cut off.
- `-c` / `--continue` never blocks startup: a missing, other-folder, or unreadable session prints one line and starts a new one.
- A search in `/model` shows models whose name or id holds what you typed before looser matches, so "1214" puts DeepSeek V4.1 Flash 1214 first.
- A dropped connection no longer ends the run when the server still counts the old request: the CLI says another reply is running and waits up to 5 minutes for it, without using up its three connection retries. Esc stops the wait. When it does give up, it says how to continue.
- Freepi asks for each model's own output limit instead of 32,768 tokens for all of them, so Particle-1 can think for longer and still write the file in the same reply.

## [0.6.54] - 2027-01-01

### Fixed
- When you have credits for one model and Premium credits, the question before spending says that the model's own credits go first.

## [0.6.53] - 2027-01-01

### Added
- Ultra Private shows a waiting animation with the elapsed time. Private answers can't stream, so the full answer arrives all at once.

## [0.6.52] - 2027-01-01

### Added
- Some codes give credits for one model only, and that model uses them first. `/model` shows how many you have when the model is private or needs premium credits. Redeeming a code says which model it is for, and how long the credits last if they expire.

### Fixed
- `/remote` stays on through server restarts and network drops: it keeps trying to reconnect for about 10 minutes. It also tells you when no Telegram link could be made, gives a fresh link when you run it again before linking, and says so when `/clear`, `/new` or `/resume` turns it off.
- `/goal status` and `/goal stop` run on the first Enter.

## [0.6.51] - 2026-12-31

### Added
- `/private-tools off` turns every model tool off for the chat: the model can't open files, run commands or use the internet. It stays off when you reopen that chat. `/private-tools on` turns tools back on.

### Fixed
- Ultra Private no longer asks "The conversation so far, including the turns on your own key, will be sent to Freepi" from the second message on. There was no own key and nothing had been switched.
- A private chat goes to another model only after you choose "Keep history & switch". Retries, shortening a long chat, subagents, image reading and Hive's command check now all follow that choice.
- In a private chat, tools that hand your text or files to another service no longer run: outside agents, image and video generation, tweet drafts, image to SVG and AI visibility reports. They work again after you switch models.
- Questions the model asks you in a private chat, and your answers, are no longer reported to Freepi. Text from a private chat is never used to pick an ad.
- A command waiting for approval no longer runs if you turn tools off first.
- Subagents in a private chat use the private model, never another one.

## [0.6.50] - 2026-12-31

### Fixed
- When a conversation is too long to send, Freepi shortens it once and sends your message again by itself, in Goal Mode too. If it still does not fit, Freepi says so and points to `/new`. Before, the conversation stayed stuck on "This conversation is too long".
- Long runs with subagents are no longer paused by mistake for not showing ads. A failed ad request is tried once more, and the ad shown at startup covers the first message for 15 minutes.
- Sign-in, media files and Agent Drive saves work on Windows with Node 22.15-22.16, 23 and 24.0-24.1. Freepi no longer mistakes an unchanged file for a replaced one.
- Sign-in works on Android (Termux), where the system refuses the way Freepi saved a new sign-in.

## [0.6.49] - 2026-12-31

### Changed
- **`/model` is clearer.** Your free and premium credits are on top, and each group heading says what pays for its models. Models are ordered cheapest first. The highlighted model has a plain explanation: who made it, its intelligence score, what pays for it, and whether you can use it now.
- Models you cannot use yet are gray and italic. Enter on one, or on **+ Buy premium credits to use these**, opens the credits page.
- A model that is free for a few days has its own **Promo** group with its end date.

### Fixed
- `/model <name>` searches for that name. It opened the full list before.
- One slow guide lookup no longer turns guides off for the rest of the turn. Freepi tries once more before it carries on without them.

## [0.6.48] - 2026-12-30

### Fixed
- Clarified **Premium credits** labeling across `/model` (`Premium credits only (not daily free credits)`, `Requires Premium credits`, `/buy-credits`) and the spend confirmation dialog (`requires Premium credits (you have X Premium credits left; daily free credits don't apply)`).
- Added a direct **Buy more Premium credits** option inside both the Premium credits confirmation prompt and the Entering Ultra Private popup so users can top up without losing their drafted message.

## [0.6.47] - 2026-12-29

### Added
- **Ultra Private (`🔒 Ultra Private`)**: renamed the credits-backed confidential TEE model (`private/qwen4-35b-uncensored`) to **Ultra Private**, with an expectation-setting confirmation window on selection (hardware-attested Intel TDX + H200 encryption, purchased credits, whole-reply delivery, `/proof`) and a privacy-boundary confirmation window when switching away with chat history (choose to clear chat history & switch, keep history & switch, or stay on Ultra Private).

### Fixed
- Subagents no longer stop with "This operation was aborted" after 40 steps and lose their work. Each one now gets 100 steps, and at the limit it reports what it found so far.
- Secret shield now hides the whole secret when two detected secrets overlap.
- Signing in or out no longer hangs forever when a leftover credentials lock cannot be removed. After about 30 seconds Freepi says the credentials are locked.
- A running Android emulator is listed once, not twice.
- The Herdr version check no longer misses the version now and then.
- `rm -rf //` now asks for confirmation, like `rm -rf /`.
- Video lengths no longer show as `1m60s` or `60.0s`.

## [0.6.46] - 2026-12-25

### Added
- Text to 3D: describe something to 3D print and the agent writes a model file, checks it with `check_3d_model` (sizes, walls, overhangs, slicing), shows its picture and saves `.3mf` and `.stl` files for your slicer. `/3d` opens an interactive view in your browser with a slider for each size, saving and 3MF, STL, GLB and drawing exports. The model code runs in a locked-down child process that can read only its own file.

### Changed
- GLM 5.3 Flash has limited capacity. If it was your saved model, the first start after updating puts you on Particle-1 and says so. Pick GLM again with `/model` and it stays.

### Fixed
- Switching models to get past a refused request now applies to that session only. Your saved model stays the one you picked.

## [0.6.45] - 2026-12-22

### Added
- `/status` shows whether Freepi's services are up, their recent uptime and the last outage. It reads the same record as [freepi.ai/status](https://freepi.ai/status).

### Changed
- The ad card above the input is labeled `Sponsored`.

## [0.6.44] - 2026-12-21

### Added
- `/tasks` (also `/subagents`): a full-screen view of every subagent in the session, with its task, steps, tool calls and live output. Press `x` twice to cancel one agent while the others keep working.
- Every subagent works from a checklist. Its row shows how many steps are done, and the card shows how much of the swarm is finished.
- `/tasks hide` replaces the subagent card with one line below the input that counts the agents; `/tasks show` brings it back. The choice is remembered.
- `/ship` tests, commits and pushes your changes, opens a pull request, and merges it once checks pass. `--draft`, `--no-merge` and `--dry-run` stop earlier.
- Swarms of up to 16 subagents in one call. Four run at a time and the rest wait their turn.
- `/share` publishes the session as a web page and prints its link, with no GitHub CLI needed. Images are left out. `/unshare` takes the sessions shared from this computer down.

### Changed
- The subagent card lists the whole swarm from the start, in a fixed order, each agent with a short title, time and tokens. Finished rows say what the agent did.
- `/changelog` shows Freepi's release notes, `/export` names its file `freepi-session-…`, and warnings, crash messages and MCP sign-in pages say Freepi.

### Fixed
- Queued agents were hidden and finished ones disappeared from the card while a swarm ran.
- Pressing Esc, or a swarm where every agent failed, dropped the card and showed only the first agent.
- Two swarms started in the same turn showed each other's agents.
- A workflow asked only to find or explain something could edit files, and its plan could include a check that ran next to the change it was checking.
- The card could be wider than a very narrow terminal.

## [0.6.43] - 2026-12-21

### Added
- Plain-English reason and one-keystroke switch + retry onto a healthy free model (Particle-1 or DeepSeek V4.1 Flash) when the chosen model has no healthy serving route or needs credits, plus `no route` badges in `/model` for temporarily unavailable models.

## [0.6.42] - 2026-12-20

### Changed
- Added built-in task guides on demand. The model can call `find_skill` with a brief task description and the technology to get a relevant guide from the Freepi server. Personal and project skills stay local and take precedence, and a failed lookup does not stop the work. Use `/skill:long-jobs` with a task to ask for a specific guide.

## [0.6.41] - 2026-12-18

### Added
- `/dream` project and global harness consolidator (`--dry-run` and `--reset`) to review recent sessions and tighten `AGENTS.md`, global memory, and reusable skills.
- Direct native multimodal vision for vision-capable models, announced by `/client-version`.

### Changed
- Raised the CLI context window for 1M-window models (DeepSeek V4/V4.1, Particle, GLM 5.3, Gemini 4, etc.) from 420k to 850k tokens to match the raised 1M server prompt cap.

## [0.6.40] - 2026-12-18

### Added
- Unified `mobile_device` tool and bundled `mobile-dev` skill for interactive iOS Simulator (`xcrun simctl` + optional `AXe`) and Android Emulator (`adb` + `uiautomator`) development, with accessibility-tree ref targeting, inline `ImageCard` screenshots, and native multimodal image attachment.
- Mid-session model-switch notice informing you that switching models reloads the prompt cache on the next turn.
- `-c` short flag for `--continue` and day-0 activation polish (contextual input placeholder, clearer starter hints).

### Changed
- Redesigned the first-launch Secret Shield opt-in prompt into a rounded violet/mint card with clean spacing.
- Bare `/secret-shield` now toggles Secret Shield directly between ON and OFF and updates the `● shield` footer badge immediately.

### Fixed
- What's New card (`WHATS_NEW_WIDGET`) now re-layouts dynamically on terminal resize so borders never wrap or break on narrower windows.
- Fixed first-launch Secret Shield prompt newline overlap with the session-resume prompt.

## [0.6.39] - 2026-12-18

### Added
- One-keystroke free-model fallback with automatic prompt replay on paid-model refusals (plus clear non-interactive hint), and three-tier `/model` grouping (**Free Unlimited**, **Free Daily Allowance**, **Credit-only**).
- External local coding agent delegation (`/agents`, `delegate_external_agent`) for locally installed `dsh`, `opencode`, `claude`, and `codex` with strict argv-only execution, env secret stripping, output redaction, and timeouts.
- Client-side reversible Secret Shield (`/secret-shield [on|off|status|clear]`): strips API keys, PEM private keys, and crypto keys/seed phrases into local placeholders before leaving your machine and transparently restores them in replies and tool calls, with a first-launch opt-in prompt and subtle `● shield` footer badge.
- Bounded Goal Mode (`/goal`) for autonomous multi-step runs with step/time budgets, pre-goal `/undo` checkpoints, loop-guard integration, and structured summaries.
- Rounded dark audio capsule with mint playhead and graceful fallback, plus column-aligned `/model` picker layout with a labeled `Premium models` divider.
- Active shell awareness, non-English language preservation, and destructive OS command guardrails.

### Changed
- Natively multimodal models now receive images directly from `capture_screenshot` and short-circuit `look_at_image` locally without an extra `/tools/vision` round-trip.
- Clearer credits footer (`4,000 free credits, 49,685 Premium credits · Free credits reset at 7:00 PM`) and deduplicated `/model` & startup credit notices.
- Updated top ad banner label to `Ads keep Freepi Free` and strengthened in-terminal 3D `preview_3d_model` guidance.

### Fixed
- Compaction overflow recovery, DSML markup stripping, reasoning-only stall retries, and quoted `desktop-and-live-browser/SKILL.md` frontmatter.

## [0.6.38] - 2026-12-17

### Added
- Background shell jobs (`bash` with `background: true`, `bg_output`, `bg_stop`, `bg_list`, and `/jobs`) with bounded output buffers, sandbox/credential guards, and automatic cleanup on exit.
- One-keystroke fenced code-block copy (`Alt+C` for latest, `Shift+Ctrl+X` / `/copy-code pick` to choose) without TUI borders or wrapping artifacts.
- `/clear` command as an alias for `/new`, interactive 3D/CAD viewport (`preview_3d_model`), and optional checkpoint labels in `/model`.
- Client-side runaway loop and automatic-compaction circuit-breaker, plus long-session context warnings at 150k / 300k / 500k tokens.
- Clickable local open and full absolute paths for generated image, SVG, and HTML files, plus signed-in `@handle (email)` in `/usage`.

### Fixed
- Model and reasoning-level choices now persist across restarts and updates; `/model` retains the cached list when `/client-version` times out.
- Eliminated idle TUI CPU spin (Termux/Linux/macOS) and isolated 80ms spinner ticks from full-transcript redraws.
- Stopped non-retryable 429 and 503 screening retry storms across lead and subagent sessions; unlocked subagents for tiered accounts with purchased credits; fixed auto-compaction fallback on premium models.
- Hardened session transcript persistence against missing files/directories mid-session and eliminated unnecessary full-transcript cloning in `emitContext`.
- Improved OpenCode session discovery across OS/env paths, added startup SDK/OpenAI packaging preflight with cache-clear recovery, and hardened `426 upgrade_required` self-heal.

## [0.6.37] - 2026-12-17

### Added
- Shadow-ref git auto-checkpoints and `/undo` to roll back recent agent file changes without touching your git history.
- Inline `ImageCard` (click to expand), side-by-side `ImageGrid` with 24-bit half-block fallback, zero-dep WAV waveform card with local audio playback, and `capture_screenshot` for visual verification.
- Framed What's New card with pre-update highlights and non-blocking background self-updates.
- Live phase/stall working status line and plain-language turn summaries with failure counts.
- `/usage` now shows your active Freepi subscription plan (`plan: <Name> (ad-free, renews|ends <Date>)`).
- Confidential TEE inference (`TIMP-E2EE-v1`) blind-proxy provider and `/proof` command.
- Auto-detected builder stack skills for Flutter, Windows ERP, Godot, and Browser Extensions.

### Changed
- `/help` is grouped into clear sections, and the git branch refreshes automatically at the end of each turn.
- Agent Drive state is isolated per Freepi account with `account_label` stored alongside credentials.
- Windows CLI reliability & paste polish: `Ctrl+V` / non-Latin `Alt+V` image & text paste, stuck-paste watchdog, and 4-line collapse chips.
- Faster startup: video capability probes collapse into one round trip.

## [0.6.36] - 2026-12-15

### Added
- When you switch to a paid model in the middle of a conversation, Freepi warns that the whole conversation is sent to the new model again, uncached, and shows the rough size and how many credits the model uses.
- When the free models are overloaded and you have paid credits, Freepi offers to continue your prompt on a paid model ("Use paid credits" or "Not now"). Nothing is charged unless you say yes.
- Web searches and docs lookups show how many credits each one used. They use your daily allowance first, then credits, even on free models.
- `/import opencode` and `--import opencode` continue an OpenCode session from this folder, next to Claude Code and Codex.
- When a message is large and you hold credits, the "send / start fresh" question now also offers "Compact with free model first". Freepi switches to a free model, compacts the conversation, switches back, and puts your message back in the editor.

### Changed
- If the startup check cannot refresh the model list, Freepi keeps the last saved list (up to 24 hours old) and says so, instead of showing one model. A free model taken from a saved list asks before it spends credits you bought, because its price may have changed.
- The question before a large message appears sooner: at 10% of your credits (it was 25%), or when the message would use 2,500 credits or more.
- Image reading explains why a request was refused, for example that it needs a linked GitHub account or a purchase, instead of a bare error.
- The agent stays on the task you asked for, reads a file before changing it, and says how far it got (written, parses, runs or tested) instead of claiming that something works. On Windows it writes bash, not PowerShell, unless it calls `powershell.exe` explicitly.

## [0.6.35] - 2026-12-10

### Added
- Freepi asks before a message spends credits you bought or were given. It asks when today's free credits are used up, and when you pick a model that uses premium credits instead of the daily free credits. The answers are "Use them", "Not now" and "Always use them (don't ask again)". "Not now" puts your message back in the editor.
- `/spend-bonus-credits ask` turns the question on and `/spend-bonus-credits auto` turns it off. Without an argument it shows both and marks the current one. The choice is stored as `spendBonusCredits` in `~/.free-pi/config.json`.
- After a model switch, the first message sends the whole conversation again. On a long conversation, a premium model now asks first and shows the estimated credits, and a free model prints a one-line notice.

### Changed
- The "Payment received" line after a purchase shows the right number of credits: 50,000 for a $5 pack. Since the 2026-12-10 pricing change, versions before 0.6.35 show a third too many on that one line. Balances and `/usage` are right in every version.
- Drawing an SVG and drafting a tweet run as background jobs on the server, so a slow first start no longer ends in a timeout.
- When output is piped or redirected, Freepi no longer reports ad impressions to the advertising network, as its terminal guidelines ask.

## [0.6.34] - 2026-12-08

### Added
- New built-in `browser` skill: Freepi can drive a headless browser with the open-source `agent-browser` tool. It opens a page or your local dev server, clicks, fills and submits forms, reads page errors, console messages and failed requests, and takes screenshots. If `agent-browser` is not installed, Freepi tells you and fetches a pinned version with `npx`.

### Changed
- The `ux-flow`, `ux-visual` and `ux-walker` skills take their browser setup and safety rules from the `browser` skill, and `ux-flow` uses its own browser session.

### Fixed
- `ux-walker` taught a "click by role and name" command that `agent-browser` rejects. The command is now `find role button click --name "Save"`.

## [0.6.33] - 2026-12-08

### Added
- New: Freepi offers a free encrypted Agent Drive (5 GB) on first start, and asks before setting one up if the model wants to use it later. Manage it with `/drive`.
- `free-pi-cli --model <id>` (or `--model=<id>`) starts the session on that model and saves it as your default, like Ctrl+S in `/model`. An id the server does not offer is ignored with a note, and your usual model is used.

### Changed
- Savant 1.4 (`savant-1.4`) reports a 3,400,000-token context window, so a session compacts at about 3.4M tokens instead of 262k. The server accepts Savant prompts up to 4,000,000 estimated tokens.
- The HTTP idle timeout is 15 minutes (pi's default is 5). Savant 1.4 sends nothing until its first token, and on a prompt of several million tokens that can take many minutes.
- The `compact100` cost arm no longer applies to Savant 1.4, so it keeps its whole window.
- `/drive delete` explains how to delete your Agent Drive: on the Agent Drive website, reached from freepi.ai/dashboard. Neither the CLI nor the model can delete it.
- If you delete your Agent Drive (or your whole Agent Drive account) on the website, Freepi says so once and turns Agent Drive off on that computer. It no longer uses the old key, never sets up a new drive on its own, and stops asking. The old key file is renamed to `agent-drive.json.deleted-<date>`, not deleted. While a deletion is still in progress, Agent Drive says so. Run `/drive setup` to start a new drive.

## [0.6.32] - 2026-12-07

### Fixed
- An Agent Drive recovery file (from `/drive backup`) can no longer reach the model. Freepi's tools refuse to read a file that holds a recovery key, wherever it is saved, and a recovery key (or the keys inside it) in any tool's output is replaced with `[redacted]`.
- Agent Drive is no longer used before this computer has claimed the drive. If the first claim failed (for example on a network error), the next Agent Drive call retries it instead of skipping it, so a second computer can no longer set up the same drive with a different key.
- Files downloaded with `agent_drive_get` are now created readable only by you (mode 0600). A file it replaces keeps its own permissions.
- `agent_drive_save` no longer writes into the reserved `/.freepi/` folder, which holds the drive's key-check file.
- The model's `write` tool and shell redirects or copies can no longer overwrite `agent-drive.json`, which holds the only copy of your drive key.
- Every Agent Drive request now has a timeout (30 s for metadata, 5 min for uploads and downloads) and stops when you cancel the tool call.
- `draft_tweet` (human-voice X post drafts) is now available to the agent. In 0.6.31 it was registered but left off the tool allowlist, so `tool_search` could not find it.

## [0.6.31] - 2026-12-07

### Added
- Agent Drive for signed-in users: the `agent_drive_save`, `agent_drive_get` and `agent_drive_list` tools let Freepi save plans, reports and handoff notes to encrypted storage that follows you across machines. The encryption key stays on your machine. Guest sessions do not get Agent Drive.
- `/drive` command with `status`, `ls`, `backup`, `import` and `help` subcommands to see and manage your Agent Drive. `/drive status` is shown as information, not a warning.
- New bundled skills: `documents-pdf`, `presentations`, `spreadsheets-finance`, `data-models`, `knowledge-work`, and the CAD skills `3d-cad`, `cad-dxf`, `cad-gltf`, `cad-print-mesh` and `cad-step`.

### Changed
- Public display text now says "Freepi" instead of the previous product spelling.
- The agent prompt now notes that cloud GPU tools can take extra time on a cold start.

## [0.6.30] - 2026-12-02

### Fixed
- `image_to_svg` (image to editable SVG) is now available to the agent. In 0.6.29 it was registered but left off the tool allowlist, so `tool_search` could not find it. It also now counts as a Freepi server tool for ads on bring-your-own-key turns.

## [0.6.29] - 2026-12-02

### Added
- Native [Herdr](https://herdr.dev) support: when running inside a Herdr pane, Freepi automatically reports `idle`, `working`, and `blocked` state to the sidebar and registers `npx --yes free-pi-cli@latest --session <id>` for session restore after a Herdr restart. Off outside Herdr (`FREEPI_HERDR=0` or `{"herdr": false}` disables it).
- Free-first `/model` picker: free models appear at the top with access labels and a divider above credit-only models.
- `create_svg` deferred tool (RunPod Unlimited-SVG) and `/gift` owner credit-code minting.
- `create_video` takes video LINKS as camera references too: `reference_video_links` accepts `{url, start_seconds, end_seconds}` entries (e.g. a YouTube watch link), downloads only that section at up to 720p with yt-dlp + ffmpeg, re-encodes it to mp4 and attaches it exactly like a local `reference_videos` clip — up to 3 references counting files and links, billed per clip second. Both binaries must be on PATH; when they are missing the tool prints the install command for your OS and never installs anything itself.

### Changed
- In an upcoming trial, Freepi may add a small test file before a coding change if your project has no tests. You can ask it to skip the test.
- `create_artifact` no longer publishes to a public URL: it saves the page into the project's `artifacts/` folder (in a topic subfolder the model picks) and rebuilds `artifacts/index.html` so every artifact is browsable from disk. Nothing is uploaded. here.now support is removed entirely.
- `free_pi_sites` is split into two tools: `create_website` publishes or updates a site from a folder, and `manage_websites` lists, checks status, rolls back, reads visitor data (only when asked) and unpublishes (with `confirm: true`). Same server API, checks and result text as before. The `freepi-sites` skill is updated to match, including the rule for choosing between `create_artifact` and `create_website`.
- Published sites no longer show an ad bar: the bar above a free site is a thin "Made on" link and a Report link, no ads. The publish notice and the `freepi-sites` skill say so.
- Clickable sponsored links in CLI search results, plus relaunch survival when the temp folder cannot be created.

## [0.6.28] - 2026-11-23

### Added
- A `freepi_stack` tool lets the agent ask which developer tools and services coding agents actually use: `top_tools` (most-used packages across Freepi sessions), `model_recommendations` (what each model recommends when asked to pick a database, payment provider and so on), and `product_report` for a product you track. Each report costs 10 cents ($0.10) of premium credits and is refused, not charged, when you have none. Tracking a product (`track_product`, `list_tracked`, `untrack_product`) is free.
- Experimental and hidden for now: a `create_video` tool renders a short clip from a structured spec and saves it under `videos/`. You pick the model and resolution from the server's catalog (`/tools/video/models` — Wan, Seedance, Veo, Kling and 30+ more); the tool prices the render in whole premium credits at provider cost — no markup — and asks you to confirm before anything is charged. On the models that take them (Wan 3.0, Seedance 2.5), `reference_videos` attaches mp4/mov clips as camera and motion references; their seconds are billed too, so they ride the price check as well as the submit. It registers only when the server enables video for the account and the catalog loads. A companion `resume_video` tool picks up an interrupted render by job id at no charge. The bundled `create-video` skill walks the agent through writing the spec.

### Changed
- Sign-in copy no longer promises a number of credits; it says "a free daily allowance" and `/usage` shows the real figure.
- After sign-in: "Signed in as @handle. Type /usage to see your allowance and credits."
- With no browser (SSH, no display), sign-in prints a connect link and code to open on any device; `--device-login` is still available for GitHub only.
- The connect link says it works for 30 minutes; the timeout and cancel lines tell you to run `npx free-pi-cli` again.
- Failed remote sign-out now points to "Sign out of all terminals" on freepi.ai/dashboard.

## [0.6.27] - 2026-11-23

### Added
- `/rename <name>` gives the current session a name; the name shows in `/resume` and in the "continue last session" offer on startup.
- Start a message with `!` to run a shell command in this folder and share its output with the model; `!!` runs it without sharing. Works on Windows too.

### Changed
- Startup is faster: your account info is fetched alongside the version check instead of after it, and `--version` / `--help` answer instantly without loading the whole CLI.
- Long sessions use less CPU: unchanged transcript lines are no longer re-rendered and re-measured on every frame.

### Fixed
- Inside herdr, the pane's agent label now reads `Freepi` instead of `pi` (via herdr's display-name metadata).
- The "update required" message names the version you need and gives the update command that matches how you installed (npx vs global), so a stale cached copy can't keep launching the old version.
- When an MCP server needs sign-in, the agent now suggests `npx free-pi-cli mcp login` (or `/mcp login` inside a session), not `pi mcp login`.
- The agent clears a finished todo list instead of carrying it into later turns.

## [0.6.26] - 2026-11-22

### Changed
- A turn with several steps shows one summary line (`Thought ×6 · Ran 8 commands · 1m 42s · ctrl+t to expand`) and only its latest tool row, instead of a "Thinking…" line and a row per step. Failed rows and rows with a link stay visible; ctrl+t shows everything.

### Fixed
- When the model provider is overloaded, you now see the server's "overloaded" message instead of a generic upstream error.
- The turn summary line stays correct after `/new`, compaction, resuming a session, and in narrow panes.
- A compact `Ran` row no longer prints raw output lines that contain a URL (such as JSON from `curl`); only `create_artifact` and the buy tool show their links.

### Added
- Web search shows one short sponsored line under its results. It follows your ad opt-out, and your search text is scrubbed before it is used.
- The agent can publish an HTML page to a public here.now link when you ask for a page, demo or report (`create_artifact`). The link is public and expires in 24 hours unless you open the claim link. It refuses content that looks like a secret.
- Inside a Herdr pane, Freepi reports idle/working/blocked and a resume command (`npx --yes free-pi-cli@latest --session <id>`) so Herdr can show status and restore the session. Off with `FREEPI_HERDR=0` or `{"herdr":false}` in `~/.free-pi/config.json`. Outside Herdr it does nothing.

## [0.6.25] - 2026-11-19

### Added
- Before you send a big message on a premium model, Freepi estimates its cost. When it would use more than a quarter of your premium credits, it asks first: send it, cancel, or start a fresh session.

### Changed
- The startup header shows the folder and git branch, dim, under the title (a long folder keeps its end).
- A failure that pi retries shows its error once with a count (`Error: … ×4`) instead of once per try.
- A sent prompt has one blank line above and below it, not two.
- While a reply is running, the empty input says "Type to steer while it works".

## [0.6.24] - 2026-11-18

### Added
- /dashboard opens your Freepi dashboard in the browser.

### Changed
- /usage points to the dashboard.
- The premium-credits message is shorter.
- Quieter tool rows: a green `✓`, a past-tense verb and a dim summary, for example `✓ Read a.ts · 4 lines` and `✓ Ran ls · 12 lines`. A failure is `✗ Ran cat x · exit 1` with its first error line. Command times show only when a command takes a second or more.
- The working line counts seconds: `Working · 12s`.
- The footer starts with the active model's name, then the folder (dropped when it would be cut to a few letters). Credit statuses are separated by `·` (the premium credits count no longer runs into the reset time). The context meter appears once the context is half full.
- `/model` confirms with the model's name: `✓ Model set to DeepSeek V4 Flash` instead of `Model: flash`.
- `FREEPI_KEEP_ENV_PROVIDERS=1` no longer uses OpenAI, Anthropic, OpenCode or OpenRouter keys from your environment.
- Safer updates and saved logins: updates run through the Node install that runs Freepi, and a saved login is tied to the server that issued it.

### Fixed
- Searches from your home folder (or any folder above Freepi's settings) work again; Freepi's own credentials are left out of the results.
- Commands with a `file://` URL or a regular expression in them no longer fail with a guard error.
- Tool output no longer hides ordinary text: only stored secrets are replaced with `[redacted]`, so URLs such as https://api.freepi.ai show normally.

## [0.6.23] - 2026-11-17

### Changed
- /remote is shown to everyone.
- When the server moves a free user to a cheaper model, the CLI says so and suggests trying the original model again in a little while.
- The terminal window and process title say Freepi instead of pi. The agent is told to use Freepi's MCP login commands.
- Free-credit wording says "up to 15,000 free credits a day". The bonus-credit notice and the subagents tip are clearer.
- The refusal for a model that needs premium credits now says so directly instead of "At capacity for free users".

### Fixed
- A broken npm beside node now produces a plain message with a suggested fix (reinstall with nvm) instead of a raw error.

## [0.6.22] - 2026-11-15

### Changed
- The /model picker shows "DeepSeek V4.1 Flash 600tps" instead of fire emojis.
- Fusion needs premium credits. Without them the CLI explains how to get credits or switch models.
- Ad delivery uses Gravity SDK 1.4.0.

## [0.6.21] - 2026-11-13

### Changed
- The /support command is removed.
- Added tool timing and reliability telemetry to help us find and fix failing tool calls.

## [0.6.20] - 2026-11-12

### Fixed
- Error messages are plain sentences instead of raw server JSON: rate limits, daily limits, sign-in expiry, server errors, connection errors and content filters show a short explanation of what happened and what to do.
- Sign-in, /login, /import, /usage, /buy-credits, web search, docs lookup, image saving, Hive, `free-pi-cli mcp` and the command sandbox explain failures in plain language.
- The final retry line reads "Gave up after N tries: <cause>" instead of "Retry failed after N attempts".
- No crash when a tool output line with wide characters or emoji is wider than the terminal.
- The default model chosen with Ctrl+S in /model is remembered after a restart.
- Long replies are cut off much less often: the reply length limit is four times higher, so "Response was truncated before completion" is rare.
- Choosing a premium model without premium credits shows one line explaining how to get credits or switch models.

## [0.6.19] - 2026-11-11

### Changed
- The ad banner now refreshes when you send a message instead of on a timer.

## [0.6.18] - 2026-11-10

### Fixed
- Ads load correctly from your first prompt.

## [0.6.17] - 2026-11-10

### Changed
- Freepi now runs full screen. Click an ad to open it. Selecting text still copies it to the clipboard, and the mouse wheel scrolls the conversation. Only http and https links open.
- The questions before Freepi starts (terms, how you found Freepi, folder trust) now use color: a bold question, a highlighted `[y/N]`, and underlined links. The wording is unchanged, and colors are off when `NO_COLOR` is set or output is not a terminal.

## [0.6.16] - 2026-11-07

### Added
- New premium model: DeepSeek V4.1 Flash Ultrafast. Find it in `/model` as `🔥🔥🔥 ultrafast`. It uses premium credits only.

### Changed
- Subagents now need credits. They use premium credit, and up to 4 run at once. Without credit, Freepi says "Subagents need credits. Run /buy-credits."
- Fusion plans with DeepSeek Flash. It used a Claude model for planning before, and those models are retired.
- When a request is refused because another stream is already running, Freepi shows the server's explanation instead of a generic error.

## [0.6.15] - 2026-11-05

### Changed
- A cleaner start. Freepi clears the screen and shows one header line, for example `›π Freepi v0.6.15 · 🔥 Particle · Free Unlimited: limited time`. The welcome text, command list and terms reminder are gone from the start screen. Run `/help` for every command. The first-run terms screen is unchanged.
- The input box shows `Try "explain this repo" · /help for commands` while it is empty.
- The status line shows your folder on the left and your credits on the right, with `🔥 model · free` on a free model. The context meter and "thinking off" are gone.
- Tool calls show as one dim line each (for example `● Bash  ls apps  (104 lines · 0.0s)`); a failed call shows its error. Press ctrl+o to see a call in full. `/tools compact|full|hidden` changes this and is remembered; `hidden` shows only a count such as `· 4 tool calls`.
- When a long conversation is compacted automatically, Freepi prints a one-line note saying earlier steps were summarized.

### Added
- `/help` lists every command, including `/tos` and `/privacy-policy`.

## [0.6.14] - 2026-11-05

### Added
- Free Unlimited for a limited time: Particle, DeepSeek V4.1 Flash and GLM 5.3 Flash use no credits. They are listed first, labelled in the model picker, and the startup header says so when you start on one.

## [0.6.13] - 2026-11-05

### Added
- Particle, a free model that uses no credits, when it is available. When Freepi starts on it, the startup header says so.

## [0.6.12] - 2026-11-05

### Added
- `/exit` quits Freepi, the same as `/quit`.
- On a first run, Freepi asks how you found it. The question is optional; press Enter to skip.

### Changed
- Freepi now needs Node 22.15 or newer (it was 22.19).
- When Freepi cannot be reached, you see "Can't reach Freepi right now. It may be restarting, or your connection may be down. Retrying automatically." and then "Reconnected to Freepi." when it is back.
- If the first response takes more than 16 seconds, Freepi says it is still waiting and that nothing has failed.
- The restart notice now says "Freepi is restarting — short delay."
- When a model's provider fails in the middle of a reply, Freepi shows a clear message: "This model's provider is failing right now. Try again in a moment, or switch models with /model."

## [0.6.11] - 2026-10-31

### Added
- `/redeem <code>` claims a credit code, such as the one in the email about the 2026-10-31 outage. You can also start with `npx free-pi-cli@latest --redeem <code>`. A code works only on the GitHub account it was issued to, and only once. If it was already used, has expired, or belongs to another account, Freepi says so in plain words.

### Changed
- Long sessions now compact earlier. Freepi reports a 200,000-token context window for every model (it was about 1 million, so compaction never ran). Compaction starts when the conversation passes about 183,600 tokens. A request over 250,000 tokens is refused with "This conversation is too long. Run /compact or start a new session with /new."

## [0.6.10] - 2026-10-29

### Added
- `/import` continues a Claude Code or Codex session in Freepi. Run `/import` for a picker, or `/import claude` or `/import codex`. Start with `--import` to pick a session at startup. Freepi asks before sending anything, and it removes secrets from the session on your machine first.
- A short random tip appears at startup on some launches. Set `FREEPI_NO_TIPS=1` to turn tips off.
- `/usage` shows your streak when the server reports one.

### Changed
- A new sign-in screen: framed, colored, with a clickable link.
- When you are out of free credits, you can keep working on spare capacity. `/usage` and the footer use new wording for this.

## [0.6.9] - 2026-10-28

### Changed
- When the guest trial runs out (or guest access is busy), sign-in opens in your browser automatically, and the sign-in link and confirmation code stay on screen. Returning guests see "Press Enter to sign in with GitHub, or Esc to keep going as a guest."
- An expired sign-in now takes you back to GitHub sign-in instead of starting a new guest trial.
- Limits (daily credits, slow lane, busy, usage limit) are shown as information with a next step, not as errors. "Payment received" and bonus notices are no longer shown in red.
- Declining the terms exits cleanly.

### Fixed
- GitHub device codes refresh instead of expiring silently.

## [0.6.8] - 2026-10-27

### Added
- While Freepi's server is being upgraded, the CLI says "Freepi is upgrading — short delay. Your request will continue automatically." If a reply is slow to start, it shows a short waiting note. The request continues on its own; nothing is lost.
- Guest trials show a bonus code in a box: sign in with GitHub (`/login`) for a one-time +10,000 credits on your first GitHub sign-in.
- `/usage` now shows your bonus credits (from promotions and sign-in bonuses) on their own line, matching the footer.

## [0.6.7] - 2026-10-26

### Changed
- `/logout` inside Freepi now signs you out of Freepi. It removes the saved sign-in and exits with "Signed out of Freepi. Restart Freepi to sign in again." Guests are told they are not signed in.
- The confirmation code shown during browser sign-in is now bold bright text, so it is easier to compare with the code on freepi.ai.

### Fixed
- A wrong "Payment received" line could appear right after signing in. The balance comparison now resets silently whenever the signed-in account changes.

## [0.6.6] - 2026-10-26

### Changed
- Sign-in is now one click in your browser. The CLI opens freepi.ai, you press "Connect this terminal" after checking that the confirmation code matches the one in your terminal, and the CLI signs in. The GitHub device code is still available with `--device-login`, and is used automatically over SSH or when no browser can be opened.
- The consent screen is shorter and the intro is one line. The version check now runs before the consent screen.
- The credits shown in the footer refresh right after you sign in with `/login`.

### Fixed
- When the server refuses sign-in or setup because Freepi is not available in your region, the CLI now shows that message instead of "HTTP 403". Other refusals that carry a message, such as "too many requests", are shown the same way.
- Guests who use `look_at_image` or `generate_image` now get a clear message to run `/login`, instead of a raw HTTP 403.

## [0.6.4] - 2026-10-26

### Added
- `look_at_image` tool: the agent can ask one question about a screenshot or image inside your project folder (PNG, JPEG or WebP, up to 5 MB) and get a text answer. Each call counts against your daily allowance. Paths outside the project folder are refused.
- Four bundled skills for reviewing an app's user experience: `ux-paths` (map user journeys), `ux-walker` (walk them in a browser), `ux-flow` (find redundancy and friction) and `ux-visual` (visual design review).

### Fixed
- The automatic update restart is skipped when npm is installed but broken, so you get the manual update message instead of a long error trace.
- The manual update message is split across short lines so terminals no longer break it mid-word.

## [0.6.3] - 2026-10-26

### Changed
- When the installed version is below the server's minimum, the CLI installs the required version itself and restarts in your project folder, instead of asking you to run an update command. The update runs from your home folder with a cleaned environment, so a project's own settings cannot affect it. If it cannot update (for example npm is missing or you are offline), it prints the manual update command as before. Set `FREEPI_NO_AUTO_UPDATE` or turn off `autoUpdate` in the config to opt out.

## [0.6.2] - 2026-10-26

### Added
- Windows: the bash tool falls back to PowerShell when bash is not installed.
- Termux: `/login` can open the browser.
- The agent follows clearer working rules: a plain status at the end of each turn, answers questions about Freepi from the built-in docs, writes large files in parts, does not print credential files, asks before risky actions, and suggests a next step.

### Fixed
- Tool calls cut off by the output limit are retried in parts.
- `/login` reports failures clearly.

## [0.6.1] - 2026-10-24

### Changed
- `/model` shows the Defense models by their real names (`abliterated-large-flash`, `deepseek-v4.1-flash-abliterated`). 
- The welcome text and `/docs` no longer say you can only run one session.
- The footer is two lines: credits left now sit on the folder line.

### Added
- Five more Defense models in `/model` (signed-in users): Abliterated Large V2, Qwen 3.6 Plus Uncensored, Gemma 4 Uncensored, GLM 4.7 Flash Heretic and Uncensored 1.2.
- Guest trial: short notes about what signing in unlocks, including the Defense models.

## [0.6.0] - 2026-10-24

### Added
- `/feedback <text>` sends feedback to the Freepi team.
- Thinking can be turned on with pi's thinking-level control (Shift+Tab). It starts off.
- Treatment users (server A/B) may be asked to continue the last session in this folder. One keypress, default Yes. `--continue` resumes it; `--new` starts fresh.
- Treatment users (server A/B) see remaining credits at startup, after `/model`, and in the footer, with a warning near the end of the allowance.

### Changed
- Signed-in users can run Freepi in more than one terminal at once.
- The Defense models show their real model names.
- Sign-in is required; the guest trial is off.

## [0.5.3] - 2026-10-23

### Fixed
- No more startup warning about `/login`. `/login` still starts GitHub sign-in.
- The bundled audit skill is now `freepi-security-audit`, so it no longer clashes with Cloudflare's `security-audit` skill.

## [0.5.2] - 2026-10-23

### Changed
- `/model` lists the Defense models right under Fusion, so security work is one step away.

## [0.5.1] - 2026-10-23

### Added
- Invite friends with `/invite`: it shows your invite code and link. When a friend signs in through your link and starts using Freepi, you both get +5,000 credits/day for 30 days.
- `/referrals` shows your referral status: signups through your link, how many qualified, and your active bonuses.

## [0.5.0] - 2026-10-23

### Added
- Try Freepi before signing in: a short guest trial runs without GitHub, then asks you to sign in to keep going.
- A Defense section in `/model` for signed-in users: models suited to security work on systems you own or are authorized to test, plus a bundled security-audit skill.
- New users get a first-session refill card, and returning users get day-2 and day-7 bonuses.

### Changed
- Thinking is hidden by default. Press Ctrl+T to show it.
- Fusion now hands off to a separate planning model through a plan tool; DeepSeek explores and builds around the plan.
- A required update no longer runs `npx` on its own; you are told how to update.

## [0.4.10] - 2026-10-21

### Added
- Generated images now display inline in terminals that support it (iTerm2, Kitty, Ghostty,
  WezTerm, Warp). Inside tmux and in other terminals you still get the saved file path.

## [0.4.9] - 2026-10-21

### Changed
- 🧨 Fusion is now much cheaper: DeepSeek V4 Pro plans and DeepSeek V4 Flash builds, so each Fusion
  turn uses a small fraction of the allowance it used to. The server now chooses the two models
  (`fusion` in `/client-version`); an older server without DeepSeek V4 Pro keeps the previous
  Argon plans, DeepSeek builds pairing.
- Fusion is listed first in the `/model` picker. The default model at startup is unchanged.

## [0.4.8] - 2026-10-21

### Added
- `generate_image` tool: the agent can create images (mockups, icons, illustrations) through the
  Freepi server and saves each one into `images/` in your project. Each image counts toward your
  daily allowance.

### Changed
- Limit messages now say when the limit clears and how many credits are left today. On the slow
  lane, the message explains the hourly limit and points to freepi.ai/extra-credits.
- A session-conflict message keeps its `/close-other-session` hint.

## [0.4.7] - 2026-10-20

### Changed
- Freepi now updates itself when a new version is required: it relaunches through
  `npx --yes free-pi-cli@<latest>` instead of asking you to run `npx free-pi-cli@latest`.
  Set `FREEPI_NO_AUTO_UPDATE=1` to opt out.
- The ad box redraws at your terminal's width after a resize, and never overflows with wide
  characters.

### Notes
- Global installs (`npm i -g`) still update and ask you to re-run once.

## [0.4.6] - 2026-10-20

### Added
- Free web search and free documentation lookup: the agent can now search the web (`web_search`)
  and look up current library docs (`docs_lookup`). Both run on the Freepi server and count
  toward your daily allowance.

## [0.4.5] - 2026-10-19

### Added
- `/reverse-engineer-anything` loads REA (Reverse Engineer Anything) reverse-engineering tools into
  the current session. Inspect JavaScript/Electron apps, .NET assemblies, Go/Rust binaries, APKs,
  websites and native binaries (with your own Ghidra, Hopper or IDA). It downloads `rea-agents` on
  first use and needs Node 22.19+, 24.11+ or 26+. Use it for lawful, authorized analysis only.

## [0.4.4] - 2026-10-19

### Changed
- Consent version 4: the terms now also say that Gravity keeps a session and visitor ID in
  `~/.free-pi/gravity` and receives usage events from Freepi. Existing users are asked to accept
  once.
- Ads served by Gravity are measured with Gravity's terminal pixel, which starts only after you
  accept the current terms. Disable it with `FREEPI_NO_GRAVITY_PIXEL=1`.
- The CLI now fires Gravity's impression pixel itself when a Gravity ad is shown.
- No other ad is shown beside a Gravity ad (Gravity's publisher rule): Freepi's own banner and
  inline ads step aside while a Gravity ad is on screen.

## [0.4.3] - 2026-10-19

### Changed
- The ad banner refreshes when the model finishes a step, at most once a minute (the 10-minute
  refresh remains as an idle fallback). A slow ad fetch never delays the agent.
- Ad requests wait up to 5 s (was 3 s).

### Added
- Users whose saved consent is older than the current version see the consent screen at startup.
  Accepting records it; declining exits, and the screen is shown again next time.

## [0.4.2] - 2026-10-14

### Changed
- Credits now sit on the right of the footer, under the model name.

## [0.4.1] - 2026-10-14

### Added
- A credits meter ("<n> credits") in the footer status bar. If you have bought credits, it reads
  "<free> + <bought> credits".
- A warning line when 10% or less of your daily credits are left, and another when you are in the
  slow lane. Each links to freepi.ai/buy.
- `/usage` now shows "X / Y credits left today" with the refill time, the slow-lane line when it
  applies, and a final "buy more credits: /buy-credits" line.

## [0.4.0] - 2026-10-13

### Added
- A `todo` tool the agent uses to track multi-step work, and a `/todos` command that shows the list.
  The open items show live above the input box (a one-line form, or a short list in a narrow
  terminal), each todo change prints a progress line in the conversation, and the list is stored in
  the session, so it follows branches and comes back on resume.
- MCP server support. You add your own servers (Freepi bundles none) in
  `~/.free-pi/agent/mcp.json`, or in a trusted project's `.pi/mcp.json`. The agent reaches their
  tools through its `codemode` tool, and `/mcp` manages the servers inside a session.
- `free-pi-cli mcp add|remove|list|login|logout`: manage MCP servers from a shell.

## [0.3.0] - 2026-10-13

### Changed
- Upgraded the underlying pi agent engine to 1.2.0; pi's install telemetry is disabled.

### Added
- `/bug` sends bug reports to the Freepi server.

### Fixed
- `free-pi-cli --session <id>` resumes a session. It was rejected as an unknown argument, and the
  printed resume command included a `--session-dir` flag the CLI does not accept.

## [0.2.18] - 2026-09-04

### Changed
- The startup consent line reads "Usage is funded by ads and training." instead of naming sessions
  directly.

## [0.2.17] - 2026-09-03

### Added
- `/tos` and `/privacy-policy` slash commands: open the Terms of Service and Privacy Policy in
  your browser.
- The consent screen and startup header now state that usage is funded by ads and by training
  on your sessions.

## [0.2.16] - 2026-09-03

### Added
- The whole ad card is one clickable link. Every row of the card carries the same link, so a
  click anywhere on the card opens the advertiser.
- `free_pi_docs` tool: the agent can answer questions about Freepi itself (what it is, the
  free allowance, credits, and the slash commands) from a built-in guide.

## [0.2.15] - 2026-09-03

### Added
- A Freepi startup screen: name and model, a welcome line, and the five Freepi commands
  (`/usage`, `/support`, `/buy-credits`, `/close-other-session`, `/update`). `ctrl+o` shows one line
  of key hints. pi's own startup header, skill list, and extension list no longer print.
- `/support` slash command: opens the advertiser currently shown in the banner. It grants nothing.

## [0.2.12] - 2026-09-01

### Added
- `/buy-credits` slash command (#241): opens the buy page with no model turn, so it works when
  you are out of usage and every request is rejected.
- `/usage` slash command: the same report as `free_pi_usage`, with no model turn.
- One readable line when the server rejects a request with a 429: the server's own buy notice at
  the wall, or a plain rate-limit line with the retry time. pi still prints its raw error and
  retries; this line sits beside it.
- A heads-up in the meter from 80% of the free daily allowance (server-owned text).
- A one-turn "Payment received — $X of usage added" line in the meter when a purchase lands.

### Changed
- `free_pi_usage` reports free usage as a percentage of today's allowance (#242). No free-usage
  dollar figure is shown anywhere (cap, spend, lifetime). Purchased credit stays in dollars.

## [0.2.11] - 2026-09-01

### Added
- **Buy more usage when the free daily cap is hit** (epic #221). A purchased credit balance
  covers usage above the free allowance and persists across days. Packs: $5 → $4.00 of usage,
  $10 → $8.00, paid by card or USDC through Stripe Checkout.
- `free_pi_buy_credits` tool (#226): ask pi to buy credits and it opens the buy page in your
  browser and prints the URL (for SSH sessions).
- `free_pi_usage` now shows the purchased balance (#227).

### Changed
- The out-of-usage line in the meter is now server-supplied (#225), so the offer and link can
  change without a CLI update. Against an older server the previous text is shown unchanged.

## [0.2.10] - 2026-08-29

### Changed
- **Freepi now pins the exact agent version it was tested against.** The dependency on
  `@earendil-works/pi-coding-agent` was a `^0.84.2` range, and because the build marks it
  external it resolved on *your* machine at install time — so a fresh install was already
  pulling 0.84.4, a version Freepi had never run a test against. Nobody chose that; npm did.
  It is now pinned to `0.84.4` (tested: 178 CLI tests, typecheck, build, and a real session with
  the ad banner, model-lock and all five extensions loaded). Adopting a newer agent is now a
  deliberate release rather than something that happens to you.
- A nightly CI canary runs the CLI against the *newest* agent release, so a breaking upstream
  change shows up as a red job instead of a user's broken install.

## [0.2.9] - 2026-08-28

Windows fixes and the first cross-platform CI, all from community pull requests by
[@andreolf](https://github.com/andreolf) on the public repo.

### Fixed
- **Windows: self-update never ran.** `npm` on Windows is `npm.cmd`, a batch file, and Node
  refuses to spawn one without a shell. The resulting error was read as "not updatable", so every
  Windows launch silently skipped the update since the feature shipped. The same bug made
  `/update` fail too.
- **Windows: sign-in never opened a browser.** `start` treats its first quoted argument as a
  window title, so the sign-in URL opened an empty console window instead of a browser.
- **Non-interactive runs no longer hang or silently do nothing.** With stdin piped from something
  that never sends a line (CI, `cat | free-pi-cli`), first-run consent waited forever. With stdin
  closed (`< /dev/null`) it printed the consent screen and exited 0 without consenting or
  launching — a success that did nothing. Both now print one line explaining that consent needs a
  terminal, and exit 1.

### Added
- `free-pi-cli logout` — removes the stored sign-in token; the next run signs in again. Purely
  local, so it works offline. Note there is no server-side revoke: the token stays valid until it
  expires.
- `free-pi-cli --version` and `--help`.
- An unrecognized argument now prints help and exits 2, instead of quietly starting a full agent
  session on a typo.

### Security
- The sign-in URL is validated before it is handed to a shell. It arrives from the server and was
  previously passed through with only `&` escaped, which on Windows left `|`, `(` and `)` able to
  run a command. It must now parse as an http/https URL, and every shell metacharacter is escaped.

## [0.2.8] - 2026-08-22

### Added
- Model picker. When the server offers more than one model, `/model` lists them and lets you
  switch; the picker is scoped to exactly the Freepi models. Backed by a server-side model
  catalog, so models can be added or changed without a CLI release. Older CLIs are unaffected —
  they keep using the single active model.

## [0.2.7] - 2026-08-21

### Changed
- The model-lock is now reliable and no longer touches your environment. 0.2.6 hid extra
  providers by deleting their API-key env vars before startup, which (a) missed HuggingFace
  (its token is `HF_TOKEN`, not `*_API_KEY`) and (b) could not hide providers discovered from
  dual-use credentials (AWS Bedrock, Google Vertex) without also deleting those credentials —
  which the agent's shell tool legitimately needs. The lock now leaves every credential in your
  shell intact and instead scopes the model picker to just the Freepi model. Set
  `FREEPI_KEEP_ENV_PROVIDERS=1` to unlock the picker and use your own providers.

## [0.2.6] - 2026-08-21

### Added
- `/close-other-session` — clear a stuck or orphaned session yourself, instead of waiting out the
  timeout, when you hit "you've already got a Freepi session running somewhere". Force-releases
  only your own account's session lease; the one-session-per-account limit is unchanged.
- `/whats-new` — show recent release highlights on demand.
- `/update` — update free-pi-cli to the latest version (a no-op on `npx`, which is always latest).
- "What's new" note shown once at startup after you update to a newer version.

### Changed
- The model list is now limited to the Freepi model instead of inheriting every provider whose
  API key happens to be in your shell (which silently bypassed Freepi). Bring your own key
  deliberately with `/login`, or set `FREEPI_KEEP_ENV_PROVIDERS=1` to keep your shell's provider
  keys.

## [0.2.5] - 2026-08-21

### Added
- The CLI now shows the model the server is actually serving (accurate status-line label) plus a
  one-line notice for trial models.
- Free **Ox Alpha** trial — a frontier preview model, free for the trial period.

## [0.2.4] - 2026-08-20

### Fixed
- Moved the Node-version guard into the bin shim so even very old Node versions get a friendly
  message instead of crashing mid-startup (undici/zstd).

## [0.2.3] - 2026-08-20

### Added
- Preflight check for Node zstd support: a clear "upgrade your Node" message instead of a crash
  mid-request.
