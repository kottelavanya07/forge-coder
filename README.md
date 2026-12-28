# Forge Coder

**A coding agent for VS Code whose agent loop runs on [TrueForge](https://github.com/truefoundry/trueforge).**

Forge Coder reads a real repository, plans a change, edits several files, and shows every change for review, hunk by hunk, before anything is written. The extension is only a *client* of a TrueForge agent and never calls a model provider directly. Everything the agent can do in the editor (search, read, edit, run tests) is exposed to it as **MCP tools**, so the agent decides what to read and change.

Built for the TrueFoundry **Forge-a-thon** (Techfest 2026-27). Test repository: [`pallets/flask`](https://github.com/pallets/flask), tag `3.1.3`.

## Contents
1. [Project overview](#1-project-overview)
2. [Features](#2-features)
3. [Architecture](#3-architecture)
4. [Technology stack](#4-technology-stack)
5. [MCP tools](#5-mcp-tools)
6. [Agent execution workflow](#6-agent-execution-workflow)
7. [Context engineering](#7-context-engineering)
8. [Diff review and safety](#8-diff-review-and-safety)
9. [Model configuration](#9-model-configuration)
10. [Security](#10-security)
11. [Installation and setup](#11-installation-and-setup)
12. [Usage](#12-usage)
13. [Evaluation and benchmarks](#13-evaluation-and-benchmarks)
14. [Known limitations](#14-known-limitations)
15. [Future improvements](#15-future-improvements)
16. [License](#16-license)

---

## 1. Project overview

**Problem.** AI coding tools often lose track of the file you care about, rewrite code you did not ask them to touch, or edit symbols that do not exist. Two things decide whether a coding agent is good: *what the model sees* (context) and *how safely changes reach your files* (review).

**Approach**
- **The loop is TrueForge's.** Sessions, turns, streaming events and tool calls come from TrueForge. The extension implements no loop.
- **The editor provides the tools.** A small MCP server inside the extension exposes eight tools. The agent uses them to explore, edit and test.
- **No silent writes.** Every edit is a proposal. You accept or reject each hunk, and applied changes can be undone.
- **Model independent.** Models are configured in TrueForge. If one fails, the extension retries and then switches to a second agent.

**Starting point.** Built from scratch with the `yo code` TypeScript scaffold. No upstream fork and no upstream agent loop.

**Repository layout**

| Path | Purpose |
|---|---|
| `src/extension.ts` | Activation, commands, inline edit |
| `src/panel.ts` | Agent panel: streaming, Stop, retries, fallback, `@` autocomplete |
| `src/mcpServer.ts` | Local MCP server and the eight tools |
| `src/review.ts` | `propose_edit`: diff, per-hunk review, apply, undo, revert, syntax check |
| `src/context.ts` | Ranked, size-budgeted `search_code` and `repo_map` |
| `src/mentions.ts` | `@file` and `@symbol` resolution |
| `src/commands.ts` | `run_command`: approval, deny-list, clean environment |
| `src/safety.ts` | Permission modes, protected paths, secret files, per-run limits |
| `src/cancel.ts` | Cancels open or queued reviews |
| `src/test/unit/` | Unit tests |
| `agents/` | Agent instructions (`instructions.md`) and the raw TrueForge export |
| `start-trueforge.ps1` | Starts TrueForge in local mode with the settings this project needs |
| `forge.config.example.json` | Example model configuration (no keys) |
| `eval/` | Evaluation harness: `tasks.json`, `checks/`, `run-eval.mjs` |
---

## 2. Features

| Capability | What it does |
|---|---|
| **Inline edit** | Select code, press `Ctrl+Alt+K`, type an instruction. A diff opens with a per-hunk checklist. |
| **Agent mode** | One request drives the TrueForge agent through a tool loop: find files, read, edit several files, run tests. You do not name the files. |
| **Context assembly** | `@file` / `@symbol` mentions with autocomplete, plus automatic retrieval (`repo_map`, ranked `search_code`, `find_symbol`), all under size budgets. |
| **Diff review and undo** | Accept or reject every hunk. Accepted hunks are applied as one undoable edit. **Undo Last Agent Change** and **Revert Last Agent Run** restore files. |
| **Streaming and cancellation** | Text and tool calls stream live. **Stop** cancels the TrueForge run and closes open reviews, so nothing is half-applied. |
| **Resilience** | Retries with backoff, resumes the conversation after temporary errors, switches to a second agent, and ends with one clear message if everything fails. |
| **Safety controls** | Permission modes, protected paths, unreadable secret files, per-run limits. |
| **Terminal commands** | `run_command` runs tests after you click **Run**. Commands that write files, use the network or change git state are blocked. |
| **Tested** | Unit tests for edits, hunks, the syntax check, mentions, command rules, retry rules and safety rules. |

---

## 3. Architecture

```mermaid
flowchart LR
  subgraph VSCode["VS Code (extension host)"]
    UI["Agent panel / inline edit"]
    SDK["TrueForge SDK client"]
    MCP["Local MCP server 127.0.0.1:7777/mcp"]
    REV["Diff review, undo, safety checks"]
    UI --> SDK
    MCP --> REV
  end
  subgraph TF["TrueForge (local mode, localhost:8790)"]
    AG["Agent loop: sessions, turns, events"]
    LLM["Model provider (configured in TrueForge)"]
    AG --> LLM
  end
  SDK -- "create session, send turn, stream events, cancel" --> AG
  AG -- "MCP tool calls (HTTP, bearer token)" --> MCP
```

**Data flow**
1. You send a request. The extension creates a TrueForge **session** for an agent and sends a **turn** with the SDK (`sessions.create`, `sessions.createTurnStream`).
2. TrueForge runs the loop and the model decides which tools to call.
3. Tool calls arrive at the extension's MCP server, which runs them against the open workspace.
4. `propose_edit` opens a diff and waits for your per-hunk decision. Only accepted hunks are written.
5. TrueForge streams events back (`model.message.delta`, `tool.response`, `turn.done`) and the panel renders them.

**Why this split.** TrueForge owns the loop, session state, streaming and tool plumbing. The extension owns what only an editor can do: read the live buffer, show diffs, apply undoable edits, confirm commands and enforce permissions.

**TrueForge features used:** sessions and turns over the SDK, streaming events, cancellation (`sessions.cancel`), MCP servers as tool sources, **deferred tool loading** (visible in the session as `list_tools` and `get_tool_info` calls), and saved agents with instructions and a tool list.

---

## 4. Technology stack

| Layer | Technology |
|---|---|
| Extension | TypeScript, VS Code Extension API (webview, `WorkspaceEdit`, content providers, `QuickPick`), esbuild |
| Agent harness | TrueForge (MIT), run locally with `npx @truefoundry/trueforge@latest` |
| Client library | `@truefoundry/trueforge-sdk`, loaded lazily so a library problem cannot stop the extension from starting |
| Tool protocol | Model Context Protocol (`@modelcontextprotocol/sdk`, Streamable HTTP), `express`, `zod` |
| Diffing | `diff` (jsdiff) |
| Tests | Node's built-in test runner, bundled with esbuild |
| Models | Any provider configured in TrueForge (see section 9) |
| Test repository | `pallets/flask` 3.1.3, Python 3.10+, `pytest` |
| Runtime | Node.js 22.14+, VS Code. Setup scripts are Windows PowerShell. |

---

## 5. MCP tools

The extension registers these tools on an MCP server called **`forge-editor`**.

| Tool | Purpose | Limits and behaviour |
|---|---|---|
| `repo_map` | Compact map of the repository: each Python file with its top-level classes and functions. Called first. | 12,000 characters (about 3k tokens). Reports how many files were left out. |
| `list_files` | List workspace files, optionally with a glob. | Ignores `.git`, `.venv`, `node_modules`, caches. |
| `search_code` | Keyword search, **ranked by file**. | 6,000 characters per result. Score uses distinct terms, frequency and location (`src/` up, changelogs down). 3 best lines per file; says how many files were cut. |
| `find_symbol` | Where a function or class is defined. | Language server when available, otherwise a `def`/`class` pattern search. |
| `outline_file` | Classes and functions of one file with line numbers. | |
| `read_file` | Read a file with line numbers. | At most 400 lines per call; tells the agent how to continue. Reads unsaved editor content. |
| `propose_edit` | Change or create a file with search/replace edits. **Never writes without review.** | Each `old_text` must match exactly once. One call per file. Python edits are syntax-checked first. |
| `run_command` | Run **one** command in the workspace root (`.venv` on `PATH`). | Needs your click on **Run**. 120 s timeout. Returns the last 6,000 characters. |

Paths are confined to the open workspace folder. `read_file` and `propose_edit` refuse secret files (section 8).

---

## 6. Agent execution workflow

**Agent mode**
1. The agent restates the request in one sentence.
2. `repo_map`, then `search_code` with 2 to 4 specific keywords, `find_symbol` or `outline_file`, then `read_file` on the line ranges it needs.
3. It writes **"Files I chose and why"**.
4. It calls `propose_edit` once per file (implementation, registration, tests, docs). Each call opens a diff and a checklist.
5. It reads each result (`Applied`, `waiting for the user's review`, or `Error`) and fixes a failed edit once.
6. When everything is applied it runs `pytest` with `run_command` (after your click), repairs failures (at most two repairs) and confirms the new name appears in the implementation, registration, tests and docs.

**Inline edit.** The command sends the file, the selected line range, the exact selected text and your instruction. The agent is told not to search and to make exactly one `propose_edit`.

**Guard rails**
- *Read budget:* after 16 read-only calls in a row without an edit, the tool tells the agent to stop exploring and edit.
- *Pending-file guard:* a second edit to a file whose review is still open is refused, so edits cannot collide or duplicate.
- *Failure notes:* if an edit fails after the agent was told it was pending, the failure is added to the agent's next tool result.
- *Queue:* reviews open one at a time.
- *Refusals are final:* when a tool refuses an action (permissions, protected path, secret file, limit), the agent must report it, not look for a way around it.

**Resilience**
1. A temporary model error (429, 5xx, timeout, network, certificate) is retried after 2 s, 6 s and 15 s. If the agent had already made progress, the retry **resumes the same conversation**.
2. If the model gives no answer, the panel switches to the **fallback agent** (a second model) and prints `Using agent "..."` so the switch is visible.
3. If that fails too, the panel shows **one clear message**, closes open reviews and states that nothing was changed.

---

## 7. Context engineering

What goes into the model's context and what stays out is the core design decision. Each source has a fixed budget.

| Source | Budget | How it is chosen |
|---|---|---|
| **Repo map** | 12,000 chars (about 3k tokens) | File and top-level names only, so the agent sees the whole layout cheaply. |
| **Ranked search** | 6,000 chars per call | Files ranked by relevance, 3 lines per file; lower-ranked files are named as "left out". |
| **Line-range reads** | 400 lines per call | The agent reads only what it needs; truncated reads say how to continue. |
| **@mentions** | 12,000 chars total; 6,000 per file; 3,500 per symbol; at most 6 | Read locally and attached to the message. The panel prints what was attached and what the budget cut. |
| **Selected code** (inline edit) | The selection | The agent already has the exact text and does not search. |

**Explicit and automatic.** Type `@` in the panel for autocomplete (`@cli` lists `src/flask/cli.py`, `tests/test_cli.py`, `docs/cli.rst`). In agent mode you name no files: the agent retrieves them through `repo_map`, ranked search, `find_symbol` and `outline_file`.

**TrueForge's context features.** Deferred tool loading keeps tool definitions out of the context until the agent asks for them (visible in the session). 

**Keeping runs short.** The read budget, a rule to mirror one similar feature, and "do not re-read attached code" keep a multi-file run to roughly 25 to 35 model requests.

---

## 8. Diff review and safety

**No silent writes.** `propose_edit` builds the proposed text in memory, then:
1. Rejects edits whose `old_text` is missing or ambiguous, with a message the agent can act on.
2. For Python files, **parses the proposed code**. If it would leave a syntax error, the edit is rejected before you see it.
3. Opens a **diff editor** and a **per-hunk checklist**. Untick hunks to reject them; `Esc` rejects everything.
4. Applies only the accepted hunks in **one `WorkspaceEdit`** (so `Ctrl+Z` undoes it) and saves.
5. Tells the agent exactly which hunks were applied or rejected.

**Undo and revert.** *Undo Last Agent Change* restores the previous content of the last edit (or deletes a file the agent created). *Revert Last Agent Run* restores every file the agent changed in its last run (one request in the panel, or one inline edit), after a confirmation.

**Cancellation.** Open and queued reviews are tied to an abort signal. **Stop** aborts them, so nothing is written after cancelling.

**Permission modes, protected paths and limits**

| Control | Behaviour |
|---|---|
| `forgeCoder.permissionMode` | `read-only`: no edits, no commands. `edits-only`: reviewed edits, no commands. `edits-and-commands` (default): reviewed edits, commands after a click on **Run**. |
| `forgeCoder.protectedPaths` | Globs the agent can never change. Default: `.git/**`, `.env*`, `*.pem`, `*.key`, lock files, `.vscode/**`, `.github/workflows/**`, `agents/**`, `LICENSE`. |
| Secret files | `.env*`, `*.pem`, `*.key` and SSH keys cannot even be read by the agent, so secrets never reach a model. `.env.example` is allowed. |
| `forgeCoder.maxFilesPerRun`, `forgeCoder.maxEditsPerCall` | At most 8 files per run and 20 edits per call by default. |

**Commands are gated too.** `run_command` always asks first and runs one command with a timeout. It blocks anything that could change files outside the review (redirection, `rm`, `del`, `mv`, `cp`, `touch`, PowerShell file cmdlets, `sed -i`), change git state (`commit`, `checkout`, `reset`, `push` and others), install packages, or use the network.

---

## 9. Model configuration

Models are configured **only in TrueForge**. The extension holds no API key and never contacts a model provider.

- **Providers:** TrueForge, **Settings > Models**: a catalog provider or any OpenAI-compatible endpoint (base URL, key, model id, context length, maximum output tokens).
- **Switching models:** edit the agent in TrueForge (**Agents > Edit > Model**). The extension does not change.
- **Fallback:** a second agent (default name `forge-coder-agent-fallback`) with the same instructions and tools but a model from a **different provider**.

**VS Code settings** (all optional)

| Setting | Default | Meaning |
|---|---|---|
| `forgeCoder.agentName` | `forge-coder-agent` | Main TrueForge agent |
| `forgeCoder.fallbackAgentName` | `forge-coder-agent-fallback` | Agent used when the main one fails |
| `forgeCoder.trueForgeUrl` | `http://localhost:8790` | TrueForge address |
| `forgeCoder.mcpPort` | `7777` | Port of the local MCP server |
| `forgeCoder.permissionMode` | `edits-and-commands` | What the agent may do (section 8) |
| `forgeCoder.protectedPaths` | see section 8 | Paths the agent may never change |
| `forgeCoder.maxFilesPerRun` | `8` | Most files proposed in one run |
| `forgeCoder.maxEditsPerCall` | `20` | Most edits in one `propose_edit` call |

**Models used in development**

| Model | Where it ran | Approximate cost | Notes |
|---|---|---|---|
| Gemini Flash (gemini-flash-latest) | Google AI Studio free tier, through TrueForge's `google-gemini` provider | $0 | Main agent. The free tier allows only about 20 requests per day per model, so a full multi-file run can use up a day's allowance. |
| Qwen2.5 3B (`qwen2.5:3b`) | Local, through Ollama on the developer's laptop | $0 | Second model for the resilience demo. Too small for multi-file edits. |
| `nvidia/nemotron-3-ultra-550b-a55b:free` | OpenRouter free tier | $0 | Tried; provider errors and daily limits made it unusable, so no results depend on it. |

`forge.config.example.json` shows the configuration shape without keys.

---

## 10. Security

- **Local only.** The MCP server binds to `127.0.0.1` and requires a bearer token (generated once, stored in VS Code's extension storage, not in the repository).
- **TrueForge local mode** has no login and keeps data in a local SQLite file. Keep it on localhost. `start-trueforge.ps1` allows only `127.0.0.1` and `localhost` as outbound hosts.
- **Workspace confinement.** Tool paths are resolved inside the open folder.
- **Human in the loop.** File changes need per-hunk acceptance and commands need a click on **Run**. `read-only` mode switches both off.
- **Protected and secret files.** The agent cannot change protected paths or read secret files, whatever the model asks. These rules are enforced in the tools, not left to the model's instructions.
- **Clean command environment.** Commands run in the workspace root with `FLASK_*` variables removed and UTF-8 forced, so results do not depend on the shell that started VS Code.
- **No secrets in the repository.** API keys exist only in TrueForge's settings.
- **Webview hardening.** The panel uses a Content-Security-Policy with a per-load nonce and loads no remote content.
- **Limits of the controls.** Deny-lists, permission modes and limits reduce mistakes; they are not a sandbox. A command you approve runs with your permissions, and there is no container isolation yet (section 15).

---

## 11. Installation and setup

**Requirements:** Node.js 22.14+, Python 3.10+, Git, VS Code. Commands are Windows PowerShell.

**1. Test repository (pinned)**
```powershell
git clone https://github.com/pallets/flask
cd flask
git checkout 3.1.3
python -m venv .venv
.venv\Scripts\activate
pip install -e . pytest
pytest tests/test_cli.py -q        # baseline: all pass
```

**2. Build the extension**
```powershell
git clone https://github.com/kottelavanya07/forge-coder
cd forge-coder
npm install
npm run compile
npm run test:unit                  # optional: runs without TrueForge or a model
```
If PowerShell blocks scripts: `Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned`.

**3. Start TrueForge (local mode)**
```powershell
.\start-trueforge.ps1
```
Open http://localhost:8790. If a model endpoint reports a certificate error behind a proxy or antivirus, first run `$env:NODE_OPTIONS = "--use-system-ca"`.

**4. Models.** In TrueForge, **Settings > Models**: add a provider and model (see `forge.config.example.json`). Keys are typed only there. Add a second model from a different provider for the fallback.

**5. Start the extension on the Flask folder**
```powershell
code -n --extensionDevelopmentPath="<path>\forge-coder" "<path>\flask"
```
**View > Output > Forge Coder** should show `MCP server listening at http://127.0.0.1:7777/mcp`.

**6. Connect the tools.** `Ctrl+Shift+P` > **Forge: Show MCP Connection Info** > **Copy Token**. In TrueForge, **Settings > Connectors**, add an MCP server `forge-editor` with URL `http://127.0.0.1:7777/mcp` and header `Authorization: Bearer <token>`. It should list 8 tools.

**7. Create the agents.** In TrueForge create `forge-coder-agent` (main model) and `forge-coder-agent-fallback` (a model from another provider). Both use all `forge-editor` tools and the instructions in [`agents/instructions.md`](agents/instructions.md).

**8. Use it.** `Ctrl+Shift+P` > **Forge: Open Agent Panel**, or select code and press `Ctrl+Alt+K`.

**Troubleshooting**

| Symptom | Fix |
|---|---|
| "Outbound URL blocked for host 127.0.0.1" when adding the connector | Start TrueForge with `start-trueforge.ps1` (it sets `OUTBOUND_URL_ALLOWED_HOSTS`) |
| Connector shows too few tools or 401 | An old extension window holds port 7777, or the token changed. Close old windows, restart, copy the token again |
| Panel cannot reach TrueForge | TrueForge is not running at `forgeCoder.trueForgeUrl` |
| 429 or 503 from the model | Provider quota or load. The panel retries, then falls back. Free tiers have small daily limits |
| `Ctrl+,` zooms instead of opening Settings | Use **File > Preferences > Settings** |

---

## 12. Usage

**Commands**

| Command | Key | What it does |
|---|---|---|
| Forge: Edit Selection | `Ctrl+Alt+K` (needs a selection) | Inline edit: instruction box, then diff and per-hunk review |
| Forge: Open Agent Panel | | Opens the chat panel in an editor tab (a sidebar view is also registered) |
| Forge: Undo Last Agent Change | | Restores the file to before the last accepted agent edit |
| Forge: Revert Last Agent Run | | Restores every file changed in the last run (asks first) |
| Forge: Show MCP Connection Info | | Shows or copies the MCP URL and token |

**Inline edit.** Select `get_debug_flag` in `src/flask/helpers.py`, press `Ctrl+Alt+K` and type an instruction. A diff and a checklist appear: `Enter` applies the ticked hunks, unticking rejects a hunk, `Esc` rejects all.

**Agent panel.** Type a request. **Stop** cancels. **New chat** starts a fresh conversation on the main agent. Typing `continue` resumes after a temporary error, or after you have reviewed edits that were waiting.

**@mentions.** Type `@` for a dropdown of files and symbols (arrow keys, `Enter`). `@file:src/flask/cli.py` and `@symbol:get_debug_flag` also work. On send, the panel prints `Attached from @mentions: ...` with what was read and what the budget cut.

**Reviewing a multi-file change.** Each file gets its own diff and checklist, one at a time. Read each diff before accepting and press `Esc` on one that does not match your request.

**Running tests.** When the agent calls `run_command`, a notification asks `Forge agent wants to run: <command>` with **Run** and **Deny**.

**The log.** Everything the panel shows is also written to **View > Output > Forge Coder**, so a run can be copied or attached to a report.

---

## 13. Evaluation and benchmarks

**Competition tasks** (Flask 3.1.3)

| Task | Instruction | Verification | Result |
|---|---|---|---|
| **A. Inline edit** | Select `get_debug_flag` in `src/flask/helpers.py`: treat `'off'` and `'n'` as false, case-insensitively, and update the docstring | `FLASK_DEBUG=off python -c "from flask.helpers import get_debug_flag; print(get_debug_flag())"` prints `False` | Verified more than once: one `propose_edit`, two hunks applied, `False` printed. |
| **B. Agent mode** (3+ files, none named) | Add a built-in `flask config` command that prints the configuration as JSON with keys containing SECRET, PASSWORD, TOKEN or KEY masked as `"***"`; it must appear in `flask --help`, be tested and documented | `pytest tests/test_cli.py -q` passes; the command prints masked JSON; the diff touches 3+ files | The agent found `src/flask/cli.py`, `tests/test_cli.py` and `docs/cli.rst` on its own, and the resulting command works (`config` in `--help`, secrets shown as `"***"`, tests pass). Status: in the runs so far the agent explored the repository and edited the files itself, but model errors (free-tier overload and daily limits) interrupted several runs, and in the rehearsal the registration line and the test were completed by hand. One clean agent-only run is still to be recorded. |
| **C. Resilience** | Make the model unreachable or use an invalid key, then repeat Task A | Editor stays responsive; clear message or automatic fallback; `git status` shows no changes | Verified: with the main agent's endpoint refusing connections, the panel retried (2 s, 6 s), printed `Switching to the fallback model`, continued on the second agent, and the workspace stayed clean.  |

**Unit tests.** `npm run test:unit` runs 90 tests in about a second, without a model or VS Code. They cover: edit validation (missing, duplicate or empty `old_text`), per-hunk acceptance (all, none or some hunks; insertions, deletions, replacements), the Python syntax check (including non-ASCII text), `@mention` parsing and limits, the `run_command` deny-list, which model errors are retried, and the safety rules (glob matching, protected paths, secret files, permission modes, per-run limits). They found and fixed a real bug: accepting only some hunks placed a pure insertion one line late.

**Live safety checks.** With the extension running: a protected path (`.git/config`) was refused, a secret file (`.env`) was refused, `read-only` mode refused edits, and **Revert Last Agent Run** removed a file the agent had created.

**Evaluation harness.** `npm run eval` runs a suite of tasks (`eval/tasks.json`, currently 8 tasks: single-file edits, a new file, a method on a class, a rename across files, and the competition's `flask config` task). For each task it resets the test repository, sends the instruction to the TrueForge agent, lets the extension apply the edits (evaluation mode, see below), runs a check script (`eval/checks/`) and the existing regression tests, and records success, test pass rate, latency, tool calls, model requests and tokens or cost. Results go to `eval/results/<time>/` as `results.csv`, `results.json` and `summary.md`.

- `npm run eval -- --repo <flask folder> --baseline` needs no model: it verifies that every check **fails on a clean repository** and that the regression tests pass. Result: all 8 checks fail on a clean repo as they must, and the regression tests pass.
- `npm run eval -- --repo <flask folder> --only t01,t02` runs real tasks. **Evaluation mode** (`forgeCoder.evalAutoAccept`, off by default, with a warning when on) applies edits and runs commands without asking, so a run can go unattended; protected paths, secret files, permission modes and the command deny-list still apply.
- <<Results: add the real numbers after your first runs, with the sample size, for example "3 of 3 attempted tasks passed with gemini-flash-latest; the free tier stopped the remaining tasks". If no real run has happened yet, write: "No model results are reported yet: the free-tier request limits (about 20 per model per day) stopped full runs."

The harness was built so more tasks can be added by writing an entry in `tasks.json` and a check script. 8 tasks is a starting point, not a benchmark of 50 to 100 tasks.

---

## 14. Known limitations

- **The review runs inside the tool call.** `propose_edit` waits for your per-hunk decision itself. TrueForge's own tool-approval events do not drive it yet. If you do not decide within about 25 seconds, the agent is told the diff is waiting and continues.
- **The review queue lives in the extension window.** Reloading the window loses reviews that are queued but not yet accepted; the agent has to resend them.
- **No real isolation.** Safety rests on permission checks and human review, not on a container or sandbox.
- **Small evaluation set.** The harness exists, but it has 8 tasks and its results depend on model quota; there is no 50 to 100 task benchmark.
- **The failure paths are partly tested.** The logic is unit-tested; retries, resume and fallback were observed in real runs, but there is no automated end-to-end test with a faulty model.
- **The syntax check covers Python only.**
- **Free-tier models are the bottleneck.** Daily limits (about 20 requests per model on the free Gemini tier), 503 overloads and OpenRouter free-model limits interrupted runs repeatedly. Small local models (3B) are too weak for multi-file edits.
- **Agents can make mistakes** (for example a test asserting a value the framework overrides). The review and the test run are the safeguards; read each diff.
- **Retrieval is lexical** (keyword ranking), not semantic. `@symbol` is Python-first.
- **Tested on Windows only.** The setup scripts are PowerShell.
- No tab completion or fill-in-the-middle (out of scope).

---

## 15. Future improvements

- **Evaluation harness:** run a suite of tasks automatically and report success rate, test pass rate, latency and tokens per task.
- **Real isolation:** run commands and edits in a container or TrueForge's sandbox, and keep a persistent review queue.
- **TrueForge-driven approval:** let `tool.approval_required` events drive the review so the turn pauses in the harness.
- **End-to-end failure tests:** simulate model timeouts, malformed tool calls and interrupted sessions against a fake model.
- **Explorer subagent:** a read-only subagent that returns a short ranked list of files with reasons, keeping the main agent's context small.
- **Better review UI:** per-hunk CodeLens and inline decorations in the real editor.
- **Semantic retrieval** (embeddings or a symbol and import graph), tree-sitter outlines for more languages, and syntax checks beyond Python.
- **Token and cost display** in the panel from TrueForge's turn metrics.
- **Contribute back to TrueForge:** documentation for allowing localhost MCP servers in local mode (the "Outbound URL blocked" error does not mention `OUTBOUND_URL_ALLOWED_HOSTS`).

---

## 16. License

MIT. See [`LICENSE`](LICENSE).

**Third-party software:** TrueForge (MIT), the Model Context Protocol TypeScript SDK, Express, zod, jsdiff, the VS Code Extension API, and Flask (BSD-3-Clause), used only as the test repository.