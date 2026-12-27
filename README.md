# Forge Coder

**An editor-native coding agent for VS Code whose agent loop runs on [TrueForge](https://github.com/truefoundry/trueforge).**

Forge Coder reads a real repository, plans a change, edits several files, and shows every change for review, hunk by hunk, before anything touches disk. The VS Code extension is only a *client* of a TrueForge agent: it never calls a model provider directly. Everything the agent can do in the editor (read, search, edit, run tests) is exposed to it as **MCP tools**, so the agent decides what to read and change.

Built for the TrueFoundry **Forge-a-thon** (Techfest 2026-27). Test repository: [`pallets/flask`](https://github.com/pallets/flask) tag `3.1.3`.

## Table of contents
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

**Problem.** Most AI coding tools lose track of the file you care about, rewrite code you did not ask them to touch, or edit symbols that do not exist. Two things decide whether a coding agent is good: *what the model sees* (context) and *how safely changes reach your files* (review).

**Approach.**
- The **agent loop is TrueForge's** (sessions, turns, streaming events, tool calls, deferred tool loading). The extension does not implement a loop.
- The **editor is the tool provider.** A small MCP server inside the extension exposes eight tools. The agent uses them to explore the repository, propose edits, and run tests.
- **No silent writes.** Every edit is a proposal. The user accepts or rejects each hunk, and applied changes are undoable.
- **Model independent.** Models are configured in TrueForge (catalog providers or any OpenAI-compatible endpoint). The extension works with whichever model the agent uses, and falls back to a second agent automatically if the first fails.

**Starting point.** Built from scratch with the `yo code` TypeScript scaffold. There is no upstream fork and no upstream agent loop.

**Repository layout**

| Path | Purpose |
|---|---|
| `src/extension.ts` | Activation, commands, inline edit command, panel registration |
| `src/panel.ts` | Agent panel (webview): streaming, Stop, retries, fallback, @mention dropdown |
| `src/mcpServer.ts` | Local MCP server and the eight editor tools |
| `src/review.ts` | `propose_edit`: diff, per-hunk review, apply, undo, syntax check |
| `src/context.ts` | Ranked, size-budgeted `search_code` and `repo_map` |
| `src/mentions.ts` | `@file` / `@symbol` resolution and autocomplete |
| `src/commands.ts` | `run_command`: approval, deny-list, clean environment |
| `src/cancel.ts` | Cancellation of open or queued reviews |
| `agents/instructions.md` | The agent's instructions (also exported as `agents/agents-export.json`) |
| `start-trueforge.ps1` | Starts TrueForge in local mode with the settings this project needs |
| `forge.config.example.json` | Example model configuration (no keys) |

---

## 2. Features

| Capability | What it does |
|---|---|
| **Inline edit** | Select code, press `Ctrl+Alt+K`, type an instruction. The agent proposes an edit and a diff opens in the editor with a per-hunk checklist. |
| **Agent mode** | A panel where one request drives the TrueForge agent through a tool loop: find files, read, edit several files, run tests. The user does not name the files. |
| **Context assembly** | Explicit `@file` / `@symbol` mentions (with autocomplete) plus automatic retrieval (`repo_map`, ranked `search_code`, `find_symbol`), all under fixed size budgets. |
| **Diff review** | Each proposed change is shown as a diff. The user accepts or rejects every hunk. Accepted hunks are applied as one undoable edit. `Forge: Undo Last Agent Change` restores the previous file. |
| **Streaming and cancellation** | Text and tool calls stream into the panel as TrueForge emits events. **Stop** cancels the TrueForge run and closes any open review, so no half-applied edits remain. The editor never blocks. |
| **Resilience** | On a model error the panel retries with backoff, resumes the same conversation after temporary errors, and switches to a second configured agent if the first does not answer. If both fail it shows one clear message and changes nothing. |
| **Terminal commands** | `run_command` lets the agent run tests (for example `pytest`). Each command needs the user's click on **Run**. |
| **Honest status** | Failed edits are reported back to the agent, so it does not claim a file is "waiting for review" when the edit was dropped. |

---

## 3. Architecture

```mermaid
flowchart LR
  subgraph VSCode["VS Code (extension host)"]
    UI["Agent panel / inline edit command"]
    SDK["TrueForge SDK client"]
    MCP["Local MCP server (127.0.0.1:7777/mcp)"]
    REV["Diff review + undo"]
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
1. The user sends a request from the panel (or the inline edit command). The extension creates a TrueForge **session** for an agent and sends a **turn** with the SDK (`sessions.create`, `sessions.createTurnStream`).
2. TrueForge runs the loop: it calls the model, which decides which tools to call.
3. Tool calls arrive at the extension's **MCP server** (Streamable HTTP, bearer token). The extension executes them against the open workspace and returns results.
4. `propose_edit` opens a diff and waits for the user's per-hunk decision. Only accepted hunks are written.
5. TrueForge streams events back (`model.message.delta`, `tool.response`, `turn.done`, ...). The panel renders them live.

**Why this split.** TrueForge owns the loop, session state, streaming and tool plumbing. The extension owns what only an editor can do: read the live buffer, search the workspace, show diffs, apply undoable edits, and confirm commands. A localhost MCP server keeps the boundary clean, so the agent (not the extension) decides what to read and change.

**TrueForge features used:** sessions and turns over the SDK; streaming events; cancellation (`sessions.cancel`); MCP servers as tool sources; **deferred tool loading** (visible in the session as `list_tools` / `get_tool_info` calls); named, saved agents with instructions and a tool allow-list.

---

## 4. Technology stack

| Layer | Technology |
|---|---|
| Extension | TypeScript, VS Code Extension API (webview, `WorkspaceEdit`, `TextDocumentContentProvider`, `QuickPick`), bundled with esbuild |
| Agent harness | TrueForge (open source, MIT), run locally with `npx @truefoundry/trueforge@latest` |
| Client library | `@truefoundry/trueforge-sdk` (TypeScript SDK; loaded lazily so a library problem can never stop the extension from activating) |
| Tool protocol | Model Context Protocol: `@modelcontextprotocol/sdk` (Streamable HTTP), `express`, `zod` for input schemas |
| Diffing | `diff` (jsdiff `structuredPatch`) for hunks |
| Models | Any provider configured in TrueForge (this project used Gemini free tier and a local Ollama model; see section 9) |
| Test repository | `pallets/flask` 3.1.3, Python 3.10+, `pytest` |
| Runtime | Node.js 22.14+, VS Code, Windows PowerShell scripts (the code itself is cross-platform) |

---

## 5. MCP tools

The extension registers these tools on the MCP server named **`forge-editor`**.

| Tool | Purpose | Limits and behaviour |
|---|---|---|
| `repo_map` | Compact map of the repository: each Python file under a folder with its top-level classes and functions. The agent calls it first to decide what to read. | Budget 12,000 characters (about 3k tokens). Shows how many files were left out. |
| `list_files` | List workspace files, optionally with a glob. | Ignores `.git`, `.venv`, `node_modules`, caches. Default 500 files. |
| `search_code` | Keyword search across the workspace, **ranked by file**. | Budget 6,000 characters per result. Score uses distinct query terms, frequency and file location (`src/` up, changelogs down). Shows 3 best lines per file and how many files were cut. |
| `find_symbol` | Find where a function or class is defined. | Uses the language server when available; falls back to a `def`/`class` pattern search. |
| `outline_file` | Classes and functions of one file with line numbers, without reading it. | |
| `read_file` | Read a file with line numbers. | At most 400 lines per call; the output cap is 20,000 characters; tells the agent how to ask for the next range. Reads unsaved editor content when the file is open. |
| `propose_edit` | Change or create a file with search/replace edits. **Never writes without review.** | Each `old_text` must match exactly once. One call per file, with an `edits` array. Python edits are syntax-checked first. See section 8. |
| `run_command` | Run **one** command in the workspace root (the `.venv` is on `PATH`). | Needs the user's click on **Run**. Blocks commands that write files, use the network, or change git state. 120 s timeout. Returns the last 6,000 characters of output. |

All file paths are confined to the open workspace folder.

---

## 6. Agent execution workflow

**Agent mode (Task B style)**
1. The agent restates the request in one sentence.
2. `repo_map`, then `search_code` with 2 to 4 specific keywords, `find_symbol` / `outline_file`, then `read_file` on the needed line ranges only.
3. It writes **"Files I chose and why"**, one line of reasoning per file.
4. It calls `propose_edit` once per file (implementation, registration, tests, docs). Each call opens a diff and a per-hunk checklist.
5. It reads each tool result: `Applied`, `waiting for the user's review`, or `Error` (then it fixes that edit once).
6. When all edits are applied it runs `pytest` with `run_command` (after the user's click), repairs failures (at most two repairs), and checks the new name appears in the implementation, registration, tests and docs.

**Inline edit (Task A style).** The command sends the file path, the selected line range, the **exact selected text** and the instruction. The agent is told not to search, to make exactly one `propose_edit`, and to stop.

**Guard rails around the loop**
- *Read budget:* after 16 read-only tool calls in a row without an edit, the tool tells the agent to stop exploring and edit.
- *Pending-file guard:* a second edit to a file whose review is still open is refused, so edits cannot collide or duplicate.
- *Failure notes:* if an edit fails after the agent was told it was pending, the failure is prepended to the agent's next tool result.
- *Reviews queue* one at a time, so two checklists never compete for the screen.

**Resilience (Task C)**
1. A temporary model error (429, 5xx, timeout, network, certificate) triggers up to three retries after 2 s, 6 s and 15 s. If the agent had already made progress, the retry **resumes the same conversation** instead of starting over.
2. A permanent error, or retries that did not help before any progress, switches to the **fallback agent** (a second model) automatically, and the panel prints `Using agent "..."` so the switch is visible.
3. If that fails too, the panel shows **one clear message**, closes open reviews, and states that nothing was changed.

---

## 7. Context engineering

What goes into the model's context, and what stays out, is the core design decision. Every step has a fixed size budget.

| Source | Budget | How it is chosen |
|---|---|---|
| **Repo map** (`repo_map`) | 12,000 chars (~3k tokens) | File → top-level names only. The agent sees the whole layout cheaply and decides what to open. |
| **Ranked search** (`search_code`) | 6,000 chars per call | Files ranked by relevance, 3 lines per file; lower-ranked files are named as "left out" so the agent can narrow the query. |
| **Line-range reads** (`read_file`) | 400 lines per call | The agent reads only the ranges it needs; truncated reads say how to continue. |
| **@mentions** (explicit context) | 12,000 chars total; 6,000 per file; 3,500 per symbol; at most 6 mentions | Resolved on the user's machine and attached to the message. The panel prints what was attached and what was cut by the budget. |
| **Selected code** (inline edit) | The selection itself | The agent already has the exact text and does not search. |

**Automatic vs explicit**
- *Explicit:* `@file` and `@symbol` mentions, with an autocomplete dropdown in the panel (`@cli` lists `src/flask/cli.py`, `tests/test_cli.py`, `docs/cli.rst`).
- *Automatic:* the agent retrieves what it needs through `repo_map`, ranked `search_code`, `find_symbol` and `outline_file`. The user never names the files in agent mode.

**TrueForge's context features.** Deferred tool loading keeps tool definitions out of the context until the agent asks for them (visible in the session). Compaction and large-result offloading are runtime options of the TrueForge agent; enable them in the agent builder. <<Confirm which of these you enabled before submitting.>>

**Keeping runs short.** A read budget (16 read-only calls in a row), a "mirror one similar feature" rule in the instructions, and "do not re-read attached code" keep runs to roughly 25 to 35 model requests for the multi-file task.

---

## 8. Diff review and safety

**No silent writes.** `propose_edit` builds the proposed text in memory, then:
1. Rejects edits whose `old_text` is missing or ambiguous (with a message the agent can act on).
2. For Python files, **parses the proposed code**; if it would leave a syntax error, the edit is rejected before the user sees it and the agent is told why.
3. Opens a **diff editor** (current vs proposed) and a **per-hunk checklist**. The user unticks hunks to reject them. `Esc` rejects everything.
4. Applies only the accepted hunks in **one `WorkspaceEdit`** (so `Ctrl+Z` undoes it) and saves.
5. Returns a precise result to the agent: how many hunks were applied, and which were rejected (so it does not resend them).

**Undo.** `Forge: Undo Last Agent Change` restores the previous content (or deletes a file the agent created). Normal editor undo also works.

**Cancellation leaves a consistent workspace.** Reviews that are open or queued are tied to an abort signal. **Stop** aborts them; nothing is written after cancellation.

**New files.** One edit with an empty `old_text` creates a file, and goes through the same review.

**Commands are gated too.** `run_command` always asks first, runs one command with a timeout, and blocks anything that could write files behind the review (redirection, `rm`/`del`/`mv`/`cp`/`touch`, PowerShell file cmdlets, `sed -i`), change git state (`git commit/checkout/reset/push/...`), install packages, or use the network.

---

## 9. Model configuration

Models are configured **only in TrueForge**. The extension has no API keys and never contacts a model provider.

- **Catalog providers or any OpenAI-compatible endpoint:** TrueForge, **Settings > Models**. For a custom provider you enter a base URL,