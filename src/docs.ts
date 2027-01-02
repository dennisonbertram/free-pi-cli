// R7: the owner-approved free-pi guide, verbatim. Do not reword, reorder, or
// add lines to this string — it is reviewed copy, not implementer prose.
// 2026-10-13: added the todo and MCP sections and the /todos and /mcp command
// lines (CLI 0.4.0). Added a "Model and restarting" section for questions the
// agent kept searching files for; the rest is unchanged.
export const FREE_PI_DOCS = `# Freepi

## What Freepi is
Freepi is a free, ad-supported coding agent for your terminal.
You run \`npx -y free-pi-cli@latest\`, sign in on freepi.ai (GitHub recommended; Google or email work too), and get free inference with
exciting models. Ads shown in the terminal pay for it. You never handle a
model API key. Config and the sign-in token live under \`~/.free-pi/agent\`.

## Ads and your data
Ads render in the terminal, in a framed card. Some ads come from Gravity, a
third-party ad provider that receives excerpts of your recent conversation
to pick a relevant ad.
Coding sessions may be used to train models. This is on the consent screen
at first run, before sign-in.

## The free allowance
Each user gets a free allowance every day. The allowance can change with
supply and demand. \`/usage\` shows how much of today's allowance is spent, as
a percentage, with token counts.
You can run Freepi in more than one terminal. If a previous session is stuck,
\`/close-other-session\` frees it.

## Credits
\`/buy-credits\` opens the buy page in your browser. The free allowance spends
first. Purchased credits cover use beyond it and do not expire.

## Model and restarting
\`/model\` shows the current model and lets you switch it; the model can change
during a session. Credits are Freepi's usage unit, not model tokens. To
restart, exit and run \`npx -y free-pi-cli@latest\` again; \`-c\` or \`--continue\` resumes the last
session.

## Commands
- \`/usage\` — spend and remaining budget today
- \`/dashboard\` — open your dashboard (usage, credits, privacy) at freepi.ai/dashboard
- \`/feedback <text>\` — send feedback to the Freepi team
- \`/tos\` — open the Terms of Service
- \`/privacy-policy\` — open the Privacy Policy
- \`/buy-credits\` — get more usage
- \`/spend-bonus-credits\` — ask before a message uses credits you bought or were given
- \`/close-other-session\` — free a stuck session on another machine
- \`/status\` — whether Freepi's services are up, with recent uptime
- \`/3d [file]\` — open the interactive 3D view of a model in your browser (default: the last one checked). Ask for something to 3D print and the agent builds, checks and saves it as .3mf and .stl
- \`/update\` — get the latest Freepi
- \`/whats-new\` — what changed in recent releases
- \`/todos\` — show the agent's todo list
- \`/mcp\` — manage your MCP servers (connect, sign in, turn on or off)

## Todo list
The agent keeps its own todo list with the \`todo\` tool, to track multi-step
work. While any item is open, the list shows live above the input box, and
each todo change prints a progress line in the conversation. \`/todos\` shows
the full list. The list belongs to the session and comes back when you resume
it.

## MCP servers
MCP (Model Context Protocol) servers give the agent extra tools, such as a
database, a browser, or an internal API. Freepi includes none; you add your
own. The agent reaches their tools by writing a short script for its
\`codemode\` tool.
Servers live in \`~/.free-pi/agent/mcp.json\`. A project can have its own
\`.pi/mcp.json\`; it is read only after you trust the project when asked.
Add a server from a shell, or ask the agent to run the command for you with
its bash tool:
\`free-pi-cli mcp add files -- npx -y @modelcontextprotocol/server-filesystem .\`
\`free-pi-cli mcp add docs --url https://example.com/mcp\`
Other commands: \`free-pi-cli mcp list\` (add \`--json\` for machine output),
\`free-pi-cli mcp remove <server>\`, \`free-pi-cli mcp login <server>\` to sign
in to a server that uses OAuth, and \`free-pi-cli mcp logout <server>\`. Add
\`-l\` to add or remove in the current project instead of globally.
Inside a session, \`/mcp\` shows each server and its tools, and lets you sign
in, reconnect, or turn a server on or off.

More at https://freepi.ai
`;
