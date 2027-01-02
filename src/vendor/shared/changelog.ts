// Shared changelog highlights used by both the CLI's what's-new card and
// GET /client-version (so users on older CLIs still see what's new in the
// latest release before updating). Keep the newest entry's version in sync
// with packages/cli/package.json (changelog.test.ts asserts it).
import { compareVersions } from "./version";

export interface ChangelogEntry {
  version: string;
  highlights: string[];
}

export const CHANGELOG_HIGHLIGHTS: ChangelogEntry[] = [
  {
    version: "0.6.56",
    highlights: [
      "3D models: gear pairs that mesh, wheels, shapes pulled along a path and smooth skins through outlines.",
      "The 3D check turns gears through whole teeth, and finds gears that do not reach each other.",
    ],
  },
  {
    version: "0.6.55",
    highlights: [
      "3D models have smoother shapes, and you can choose the color and material of each part in /3d.",
      "When your request clearly fits one of Freepi's guides, such as browser games, Freepi loads it before work starts.",
      "Every new chat starts on Particle-1. A model you pick with /model stays with that chat.",
      "Phone screenshots show the page at its true width, and Freepi can capture lower parts of a page.",
    ],
  },
  {
    version: "0.6.54",
    highlights: ["If you have credits for one model, Freepi now says they are used before your Premium credits."],
  },
  {
    version: "0.6.53",
    highlights: ["Ultra Private now shows a waiting animation, because private answers arrive all at once."],
  },
  {
    version: "0.6.52",
    highlights: [
      "Codes can now give credits for one model only. That model uses them first.",
      "/remote now reconnects by itself after a network drop.",
    ],
  },
  {
    version: "0.6.51",
    highlights: [
      "Ultra Private no longer stops after your first message to ask about your own key.",
      "A private chat never goes to another model unless you choose to keep its history when you switch.",
      "New: /private-tools off turns the model's tools off, so it can only chat.",
    ],
  },
  {
    version: "0.6.50",
    highlights: [
      "Long conversations keep going: when one gets too long, Freepi shortens it and sends your message again by itself, in Goal Mode too.",
      "Long runs with subagents are no longer paused by mistake for not showing ads.",
      "Sign-in works again on Windows with Node 23 and early Node 24, and on Android (Termux).",
    ],
  },
  {
    version: "0.6.49",
    highlights: [
      "A clearer /model: your free and premium credits on top, the cheapest models first, and a plain explanation of each model.",
      "Models you cannot use yet are gray. Press Enter on one to buy premium credits.",
      "/model followed by a name now searches for that name.",
      "One slow guide lookup no longer turns guides off for the rest of the turn.",
    ],
  },
  {
    version: "0.6.48",
    highlights: [
      "Clearer Premium credits labels in /model and confirmation prompts, with a direct 'Buy more Premium credits' option right in the prompt.",
    ],
  },
  {
    version: "0.6.47",
    highlights: [
      "Subagents finish big jobs: each one gets more steps and reports what it found if it runs out.",
      "Ultra Private (Hardware TEE): pick 🔒 Ultra Private in /model for end-to-end encrypted inference paid with Freepi credits (no ads, no traces, no training).",
      "Clear confirmation dialogs when entering Ultra Private and when leaving it with private chat history (option to clear chat history or stay private).",
    ],
  },
  {
    version: "0.6.46",
    highlights: [
      "Text to 3D: describe a part and Freepi designs it, checks it for printing and saves files for your slicer.",
      "/3d opens your model in the browser, with a slider for each size.",
    ],
  },
  {
    version: "0.6.45",
    highlights: [
      "/status shows whether Freepi's services are up, with recent uptime and the last outage.",
      "The ad card is now labeled Sponsored.",
    ],
  },
  {
    version: "0.6.44",
    highlights: [
      "Run up to 16 subagents in one go and follow them all: each one shows its checklist progress, and /tasks opens any of them live.",
      "/tasks hide swaps the subagent card for a one-line count.",
      "/share publishes your session as a web page with a link to send. /unshare takes it down.",
    ],
  },
  {
    version: "0.6.43",
    highlights: [
      "When a chosen model has no healthy route or needs credits, Freepi explains why and offers one keypress to switch to a healthy free model and retry your prompt.",
      "The /model picker now marks models with no healthy route right now.",
    ],
  },
  {
    version: "0.6.42",
    highlights: [
      "Freepi can now fetch a built-in task guide from the Freepi server before it starts specialized work.",
    ],
  },
  {
    version: "0.6.41",
    highlights: [
      "New /dream command (--dry-run, --reset) reviews recent sessions to tighten project AGENTS.md, global memory, and reusable skills.",
      "Direct native multimodal vision for vision-capable models.",
      "Expanded context window to 850k tokens (up from 420k) for 1M-window models like DeepSeek V4/V4.1, Particle, GLM 5.3, and Gemini 4.",
    ],
  },
  {
    version: "0.6.40",
    highlights: [
      "Unified mobile_device tool + mobile-dev skill for iOS Simulator and Android Emulator development (accessibility-tree targeting, inline screenshots, and native multimodal vision).",
      "Redesigned Secret Shield first-launch card, bare /secret-shield ON/OFF toggle, and mid-session model-switch prompt-cache reload notice.",
      "Responsive What's New card that re-layouts cleanly when you resize your terminal window.",
      "New -c short flag for --continue and day-0 startup polish.",
    ],
  },
  {
    version: "0.6.39",
    highlights: [
      "One-keystroke free-model fallback with automatic prompt replay on paid-model refusals, plus Free Unlimited / Free Daily Allowance / Credit-only grouping in /model.",
      "Bounded Goal Mode (/goal) for multi-step runs with checkpoints and summaries, plus external local coding agent delegation (/agents for dsh, OpenCode, Claude, Codex).",
      "Client-side Secret Shield (/secret-shield), native multimodal vision, rounded dark audio capsule, and clearer Free vs. Premium credits footer.",
      "Active shell awareness, non-English language preservation, destructive OS command guardrails, compaction overflow recovery, DSML cleanup, and reasoning-only stall retries.",
    ],
  },
  {
    version: "0.6.38",
    highlights: [
      "Background shell jobs: run dev servers and watchers without blocking the session, and manage them with /jobs.",
      "Model and reasoning-level choices now persist across sessions, and /model keeps its cached list if startup is slow.",
      "One-keystroke code-block copy (Alt+C for latest, Shift+Ctrl+X to pick) without TUI borders, plus /clear as an alias for /new.",
      "Lower idle CPU and smoother spinner frames, runaway loop circuit-breaker, resilient long sessions, and clearer /usage + OpenCode import.",
    ],
  },
  {
    version: "0.6.37",
    highlights: [
      "Shadow-ref git auto-checkpoints and /undo let you roll back agent edits cleanly.",
      "Inline ImageCard, side-by-side ImageGrid, WAV waveform playback, and capture_screenshot visual verification.",
      "Live phase/stall status line, plain-language turn summaries, framed What's New card, and non-blocking background updates.",
      "Active subscription plans now show in /usage, /help is grouped by section, and Windows paste & reliability got a major polish.",
    ],
  },
  {
    version: "0.6.36",
    highlights: [
      "Switching to a paid model mid-conversation now warns that the whole conversation is sent again.",
      "When the free models are overloaded, Freepi offers to continue on your paid credits. It never charges without a yes.",
      "Web searches and docs lookups show what each one cost.",
      "A large message can be compacted on a free model first, and /import opencode continues an OpenCode session.",
    ],
  },
  {
    version: "0.6.35",
    highlights: [
      "Freepi now asks before a message spends credits you bought or were given. /spend-bonus-credits changes that.",
      "After a model switch, Freepi tells you when the first message sends the whole conversation again.",
      "The \"Payment received\" line shows the right number of credits after a purchase.",
    ],
  },
  {
    version: "0.6.34",
    highlights: [
      "Freepi can now use a real browser. Ask it to open your app, click through it and report what happened, including page errors and failed requests.",
    ],
  },
  {
    version: "0.6.33",
    highlights: [
      "Get 5 GB of free encrypted storage with Agent Drive! Type /drive to set it up.",
      "Savant 1.4 now keeps up to about 3.4 million tokens of context before compacting (it was 262k).",
      "New: free-pi-cli --model <id> starts on that model and keeps it as your default, e.g. --model savant-1.4.",
    ],
  },
  {
    version: "0.6.32",
    highlights: [
      "Agent Drive safety fixes: recovery files are kept away from the model, the drive is claimed before first use, and downloads are private to you.",
      "draft_tweet is now available for drafting X posts.",
    ],
  },
  {
    version: "0.6.31",
    highlights: [
      "Free Agent Drive for signed-in users: Freepi can save your plans, reports and handoff notes to encrypted storage that follows you across machines. Type /drive to see yours.",
      "New built-in skills for PDFs and documents, presentations, spreadsheets, data models and CAD files.",
    ],
  },
  {
    version: "0.6.30",
    highlights: [
      "Ask Freepi to turn a PNG, JPEG or WebP into an editable SVG: image_to_svg now works (it was not reachable in 0.6.29).",
    ],
  },
  {
    version: "0.6.29",
    highlights: [
      "Native Herdr support: reports idle/working/blocked in Herdr panes and restores your exact session after a restart.",
      "/model now lists free models first with clear access labels above credit-only models.",
      "create_website + manage_websites replace free_pi_sites, and create_artifact saves locally into artifacts/.",
    ],
  },
  {
    version: "0.6.28",
    highlights: [
      "Sign-in says what to expect: a link that works for 30 minutes, and over SSH a link to open on any device.",
      "After signing in you see \"Signed in as @you\" and are pointed to /usage for your allowance.",
      "New: freepi_stack reports which tools coding agents use and recommend, 10 cents of premium credits per report.",
    ],
  },
  {
    version: "0.6.27",
    highlights: [
      "New: /rename names the session, and ! runs a shell command right from the prompt.",
      "Startup is faster, and --version / --help answer instantly.",
      "Long sessions redraw less, so the TUI uses less CPU while a reply streams.",
    ],
  },
  {
    version: "0.6.26",
    highlights: [
      "A turn with several steps folds into one summary line; press ctrl+t to expand.",
      "The agent can publish an HTML page to a public here.now link when you ask for one.",
      "Web search shows a short sponsored line, and an overloaded provider now says so.",
    ],
  },
  {
    version: "0.6.25",
    highlights: [
      "Before a big message on a premium model, Freepi asks first when it would use over a quarter of your premium credits.",
      "The header shows your folder and git branch, and a repeated error shows once with a count.",
    ],
  },
  {
    version: "0.6.24",
    highlights: [
      "New: /dashboard opens your Freepi dashboard. /usage now points to it.",
      "The premium-credits message is shorter.",
      "Quieter tool rows, a working-time counter, a clearer footer, and /model says which model it set.",
      "Searches from your home folder work again, and commands with file:// URLs or regular expressions no longer hit a guard error.",
      "Safer updates and saved logins.",
    ],
  },
  {
    version: "0.6.23",
    highlights: [
      "/remote is now shown to everyone.",
      "If you are moved to a cheaper model, Freepi tells you and suggests trying again later.",
      "A model that needs premium credits now says so plainly, with how to get them or which models to switch to.",
    ],
  },
  {
    version: "0.6.22",
    highlights: [
      "The /model picker now shows \"DeepSeek V4.1 Flash 600tps\" instead of fire emojis.",
      "Fusion needs premium credits; without them the CLI explains how to get credits or switch models.",
    ],
  },
  {
    version: "0.6.21",
    highlights: ["The /support command is removed."],
  },
  {
    version: "0.6.20",
    highlights: ["Error messages are now plain sentences instead of raw server text."],
  },
  {
    version: "0.6.19",
    highlights: ["The ad banner now refreshes when you send a message, not on a timer."],
  },
  {
    version: "0.6.18",
    highlights: ["Ads load correctly from your first prompt."],
  },
  {
    version: "0.6.17",
    highlights: [
      "Freepi now runs full screen. Click an ad to open it; selecting text still copies it, and the mouse wheel scrolls.",
      "The questions before start (terms, how you found Freepi, folder trust) now use color.",
    ],
  },
  {
    version: "0.6.16",
    highlights: [
      "New premium model: DeepSeek V4.1 Flash Ultrafast. Find it in /model as 🔥🔥🔥 ultrafast. It uses premium credits only.",
      "Subagents now need credits: they use premium credit, and up to 4 run at once.",
      "Fusion plans with DeepSeek Flash, since the Claude models are retired.",
    ],
  },
  {
    version: "0.6.15",
    highlights: [
      "A cleaner start: the screen clears and a one-line header shows the model. Commands are behind /help, and the status line shows your folder and credits.",
    ],
  },
  {
    version: "0.6.14",
    highlights: [
      "Free Unlimited for a limited time: Particle, DeepSeek V4.1 Flash and GLM 5.3 Flash use no credits. They are at the top of the model list.",
    ],
  },
  {
    version: "0.6.13",
    highlights: [
      "New: Particle, a free model that uses no credits, when it is available.",
    ],
  },
  {
    version: "0.6.12",
    highlights: [
      "Freepi now tells you what's happening when it's slow or can't connect. Also new: /exit.",
    ],
  },
  {
    version: "0.6.11",
    highlights: [
      "/redeem <code> claims a credit code, like the one in the outage apology email. It works once, on the account it was issued to.",
      "Long sessions now compact earlier, so they are less likely to hit the context limit.",
    ],
  },
  {
    version: "0.6.10",
    highlights: [
      "/import continues a Claude Code or Codex session in Freepi. It asks before sending anything and removes secrets locally first.",
      "Out of free credits? You can keep working on spare capacity. /usage and the footer now say so.",
      "A new sign-in screen, and a short random tip at startup (set FREEPI_NO_TIPS=1 to turn tips off).",
    ],
  },
  {
    version: "0.6.9",
    highlights: [
      "When the guest trial runs out, sign-in opens in your browser automatically, and the link and code stay on screen.",
      "An expired sign-in takes you back to GitHub sign-in instead of starting a new guest trial.",
      "Limits (daily credits, slow lane, busy, usage limit) now show as information with a next step, not as errors.",
    ],
  },
  {
    version: "0.6.8",
    highlights: [
      "During a server upgrade Freepi now says it is upgrading and that your request will continue automatically.",
      "Guest trials show a bonus code: sign in with GitHub (/login) for a one-time +10,000 credits.",
      "/usage now shows your bonus credits on their own line, matching the footer.",
    ],
  },
  {
    version: "0.6.7",
    highlights: [
      "/logout now signs you out of Freepi: it removes your saved sign-in and exits. Restart Freepi to sign in again. Guests are told they are not signed in.",
      "The confirmation code shown during browser sign-in is now bold and bright, so it is easy to compare with the one on freepi.ai.",
      "Fixed a wrong \"Payment received\" line that could appear right after signing in.",
    ],
  },
  {
    version: "0.6.6",
    highlights: [
      "Sign-in is now one click in your browser: press \"Connect this terminal\" on freepi.ai after checking the confirmation code. The GitHub device code is still used over SSH or without a browser, or with --device-login.",
      "Shorter consent screen and a one-line intro. The version check now runs before consent, and the footer credits refresh right after /login.",
      "If Freepi is not available in your region, sign-in says so instead of showing \"HTTP 403\". Guests using look_at_image or generate_image are told to run /login.",
    ],
  },
  {
    version: "0.6.4",
    highlights: [
      "New look_at_image tool: the agent can ask a question about a screenshot or image in your project (PNG, JPEG or WebP, up to 5 MB). It counts against your daily allowance.",
      "Four bundled skills for reviewing an app's user experience: ux-paths, ux-walker, ux-flow and ux-visual.",
      "The automatic update restart now checks that npm is working first, and the manual update message wraps cleanly in narrow terminals.",
    ],
  },
  {
    version: "0.6.3",
    highlights: [
      "When your version is older than the minimum, Freepi now updates itself and restarts in the same folder, instead of asking you to run a command.",
    ],
  },
  {
    version: "0.6.2",
    highlights: [
      "Clearer status at the end of each turn, and a suggested next step.",
      "Questions about Freepi are answered from the built-in docs.",
      "Large files are written in parts, and credential files are never printed.",
      "The agent asks before risky actions.",
      "Tool calls cut off by the output limit are retried in parts.",
      "/login reports failures clearly, and opens the browser on Termux.",
      "Windows: the bash tool falls back to PowerShell when bash is missing.",
    ],
  },
  {
    version: "0.6.1",
    highlights: [
      "/model shows the Defense models by their real names.",
      "Five more Defense models: Abliterated Large V2, Qwen 3.6 Plus Uncensored, Gemma 4 Uncensored, GLM 4.7 Flash Heretic and Uncensored 1.2.",
      "The footer is two lines: credits left now sit next to the folder name.",
      "The welcome text no longer says you can only run one session.",
    ],
  },
  {
    version: "0.6.0",
    highlights: [
      "Send feedback with /feedback <what you think>.",
      "Turn thinking on with the thinking-level control (Shift+Tab). It starts off.",
      "Run Freepi in more than one terminal at once.",
      "Pick up your last session in this folder when you start Freepi (some users).",
      "The Defense models now show their real model names.",
    ],
  },
  {
    version: "0.5.3",
    highlights: [
      "No more startup warning about /login.",
      "The bundled audit skill is now freepi-security-audit, so it no longer clashes with Cloudflare's security-audit skill.",
    ],
  },
  {
    version: "0.5.2",
    highlights: ["/model now lists the Defense models right under Fusion."],
  },
  {
    version: "0.5.1",
    highlights: [
      "Invite friends with /invite: when a friend signs in through your link and starts using Freepi, you both get +5,000 credits/day for 30 days.",
      "/referrals shows your signups, how many qualified, and your active bonuses.",
    ],
  },
  {
    version: "0.5.0",
    highlights: [
      "Thinking is hidden by default. Press Ctrl+T to show it.",
      "New Defense section in /model (signed-in users): models for security work on systems you own or may test, plus a bundled security-audit skill.",
      "Try Freepi before signing in with a short guest trial.",
      "Fusion now hands off to a separate planning model through a plan tool, and DeepSeek explores and builds around the plan.",
    ],
  },
  {
    version: "0.4.10",
    highlights: [
      "Images you generate now show right in your terminal (iTerm2, Kitty, Ghostty, WezTerm, Warp). Other terminals still get the saved file path.",
    ],
  },
  {
    version: "0.4.9",
    highlights: [
      "🧨 Fusion is now much cheaper: DeepSeek V4 Pro plans and DeepSeek V4 Flash builds, so each Fusion turn uses a small fraction of the allowance it used to. Fusion is also listed first in /model.",
    ],
  },
  {
    version: "0.4.8",
    highlights: [
      "The agent can now make images: ask for a mockup, icon or illustration and generate_image saves it into your project's images/ folder. Each image counts toward your daily allowance.",
      "Clearer limit messages: you now see when a limit clears and how many credits you have left today.",
    ],
  },
  {
    version: "0.4.7",
    highlights: [
      "Freepi now updates itself when a new version is required: no more running npx free-pi-cli@latest.",
      "The ad box redraws at your terminal's width after a resize, and never overflows with wide characters.",
    ],
  },
  {
    version: "0.4.6",
    highlights: [
      "Free web search and documentation lookup: the agent can now search the web (web_search) and look up current library docs (docs_lookup). Both run on the Freepi server and count toward your daily allowance.",
    ],
  },
  {
    version: "0.4.5",
    highlights: [
      "New /reverse-engineer-anything command: loads REA reverse-engineering tools (apps, binaries, APKs, websites) into the session. For lawful, authorized analysis only.",
    ],
  },
  {
    version: "0.4.4",
    highlights: [
      "Updated terms: you'll be asked to accept them once.",
      "Some ads now come from Gravity, measured with a small tracker. Turn it off with FREEPI_NO_GRAVITY_PIXEL=1.",
    ],
  },
  {
    version: "0.4.3",
    highlights: [
      "The ad banner now refreshes while you work, at most once a minute.",
      "If our terms have changed since you signed up, you'll be asked to review and accept them.",
    ],
  },
  {
    version: "0.4.2",
    highlights: ["Credits now sit on the right of the footer, under the model name."],
  },
  {
    version: "0.4.1",
    highlights: [
      "The footer now shows your credits left, including any you bought. A warning appears when you are low or in the slow lane.",
      "/usage shows credits left today and when they refill, with /buy-credits to get more.",
    ],
  },
  {
    version: "0.4.0",
    highlights: [
      "The agent now keeps a todo list for multi-step work: it shows live above the input box, and /todos shows the full list.",
      "Add your own MCP servers: `npx free-pi-cli mcp add`, then /mcp in a session to manage them.",
    ],
  },
  {
    version: "0.3.0",
    highlights: [
      "Upgraded the underlying agent engine.",
      "/bug now sends reports to the Freepi team.",
      "`npx free-pi-cli --session <id>` resumes a session again.",
    ],
  },
  {
    version: "0.2.19",
    highlights: [
      "More models to pick from: Solar Pro 4, GLM 5.3 Flash, and a Groq speed lane. /model to switch.",
      "The model picker now shows how far each model stretches your daily allowance.",
      "Update notices and the resume command now name Freepi, not pi.",
    ],
  },
  {
    version: "0.2.18",
    highlights: [
      "Clearer wording in the startup consent line.",
    ],
  },
  {
    version: "0.2.17",
    highlights: [
      "/tos and /privacy-policy open the Terms and Privacy Policy in your browser.",
      "The consent screen and startup header now state that usage is funded by ads and training.",
    ],
  },
  {
    version: "0.2.16",
    highlights: [
      "The whole ad card is now one clickable link.",
      "Ask the agent about Freepi: it can explain the allowance, credits, and commands.",
    ],
  },
  {
    version: "0.2.15",
    highlights: [
      "New startup screen: the model, a welcome line, and the five Freepi commands.",
      "/support opens today's advertiser in your browser. It grants nothing.",
    ],
  },
  {
    version: "0.2.14",
    highlights: [
      "No user-facing changes. This version tests the automated npm publish from GitHub Actions.",
    ],
  },
  {
    version: "0.2.13",
    highlights: [
      "Purchased balance is now shown as credits — $5 buys 50,000 credits, $10 buys 100,000.",
      "The usage summary is cleaner: your free allowance still shows as a percentage, with token counts, and no request tally.",
    ],
  },
  {
    version: "0.2.12",
    highlights: [
      "New: /buy-credits and /usage slash commands — work instantly, even when you are out of usage.",
      "Free usage is shown as a percentage, never a dollar figure; purchased credit stays in dollars.",
      "Clearer messages: one readable line when a request is rejected, a heads-up at 80% of your daily allowance, and a confirmation when a purchase lands.",
    ],
  },
  {
    version: "0.2.11",
    highlights: [
      "Out of free usage? You can now buy more — $5 or $10 packs, card or USDC. Ask Freepi to \"buy credits\" or follow the link in the out-of-usage notice.",
      "The out-of-usage notice now comes from the server, and `free_pi_usage` shows your purchased balance.",
    ],
  },
  {
    version: "0.2.10",
    highlights: [
      "Freepi now installs an exact, tested version of the underlying agent — an upstream release can no longer change your CLI without us testing it first.",
    ],
  },
  {
    version: "0.2.9",
    highlights: [
      "Windows: self-update and browser sign-in actually work now — both had been broken since they shipped.",
      "Running without a terminal (CI, piped input) now says so and exits, instead of hanging or quietly doing nothing.",
      "New: `free-pi-cli logout`, `--version` and `--help`.",
    ],
  },
  {
    version: "0.2.8",
    highlights: [
      "You can now pick between models — run /model to see the list and switch (when the server offers more than one).",
    ],
  },
  {
    version: "0.2.7",
    highlights: [
      "The model list now reliably shows just the Freepi model — including HuggingFace, AWS, and Vertex — while leaving every credential in your shell untouched.",
    ],
  },
  {
    version: "0.2.6",
    highlights: [
      "New: /close-other-session clears a stuck session so you're never locked out waiting.",
      "New: /whats-new and /update commands.",
      "The model list now shows just the Freepi model (add your own keys with /login).",
      "This 'what's new' note, shown once after an update.",
    ],
  },
  {
    version: "0.2.5",
    highlights: [
      "The model you're actually using now shows correctly in the status line.",
      "Free Ox Alpha trial — a frontier preview model, on the house.",
    ],
  },
  {
    version: "0.2.4",
    highlights: ["Fixed a startup crash on older Node versions."],
  },
  {
    version: "0.2.3",
    highlights: ["Friendly 'please upgrade Node' message instead of a crash mid-request."],
  },
];

/** Highlights for a specific version, or undefined if none are recorded. */
export function highlightsFor(version: string): string[] | undefined {
  return CHANGELOG_HIGHLIGHTS.find((e) => e.version === version)?.highlights;
}

/**
 * Returns changelog entries strictly newer than `fromVersion` and up to
 * `toVersion` (inclusive), newest first, bounded by `maxVersions` and
 * `maxBullets` so multi-version jumps stay crisp and readable.
 */
export function whatsNewSince(
  fromVersion: string,
  toVersion: string,
  entries: readonly ChangelogEntry[] = CHANGELOG_HIGHLIGHTS,
  opts: { maxVersions?: number; maxBullets?: number } = {},
): ChangelogEntry[] {
  const maxVersions = opts.maxVersions ?? 3;
  const maxBullets = opts.maxBullets ?? 8;
  if (compareVersions(fromVersion, toVersion) !== -1) return [];

  const matched = entries.filter((e) => {
    if (e.highlights.length === 0) return false;
    const afterFrom = compareVersions(fromVersion, e.version);
    const upToTarget = compareVersions(e.version, toVersion);
    return afterFrom === -1 && upToTarget !== null && upToTarget <= 0;
  });

  const out: ChangelogEntry[] = [];
  let bullets = 0;
  for (const entry of matched) {
    if (out.length >= maxVersions || bullets >= maxBullets) break;
    const remaining = maxBullets - bullets;
    const slice = entry.highlights.slice(0, remaining);
    if (slice.length > 0) {
      out.push({ version: entry.version, highlights: slice });
      bullets += slice.length;
    }
  }
  return out;
}
