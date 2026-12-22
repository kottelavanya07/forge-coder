# Forge Coder: a coding agent for VS Code on TrueForge

A VS Code extension whose agent loop runs on [TrueForge](https://github.com/truefoundry/trueforge) in local mode. The extension is only a TrueForge client: it creates sessions and sends turns through `@truefoundry/trueforge-sdk` and renders the streamed events. It never calls a model provider directly.

## Starting point
Built from scratch with the `yo code` TypeScript scaffold. No upstream fork, no upstream agent loop.

## What it does
- **Inline edit** (`Ctrl+Alt+K` on a selection): you type an instruction, the agent proposes an edit, and a diff opens in the editor with a per-hunk checklist.
- **Agent mode** (`Forge: Open Agent Panel`): one request drives a TrueForge agent through a tool loop (find, read, edit, run tests). The agent decides which files to read and change.
- **Context assembly**: `repo_map` (compact map of the repo, size-budgeted), ranked and size-budgeted `search_code`, `find_symbol`, `outline_file`, and line-range `read_file`. TrueForge's deferred tool loading keeps the tool definitions out of the context until needed.
- **Diff review and undo**: `propose_edit` never writes silently. You accept or reject each hunk; accepted hunks are applied as one undoable edit, and `Forge: Undo Last Agent Change` restores the previous file. Edits that would leave a Python file with a syntax error are rejected before you see them.
- **Streaming and cancellation**: text and tool calls stream into the panel. **Stop** cancels the TrueForge run and closes any open review, so no half-applied edits.
- **Resilience**: on a model error the panel retries with backoff, then switches automatically to a second configured agent (a second model). If both fail it shows one clear message and changes nothing.
- **Terminal commands**: `run_command` runs one command (for example `pytest`) only after you click **Run**. Commands that write files, use the network or change git state are blocked.

## How the extension talks to TrueForge
The extension starts a local MCP server (Streamable HTTP on `127.0.0.1:7777/mcp`, bearer token) that exposes the editor tools `repo_map`, `list_files`, `read_file`, `search_code`, `find_symbol`, `outline_file`, `propose_edit` and `run_command`. TrueForge connects to it as an MCP server named `forge-editor`; the agent calls the tools. The agent definition is in `agents/` (`instructions.md`, plus the raw export `agents-export.json`).

## Setup from a clean clone
Requirements: Node 22.14+, Python 3.10+, Git, VS Code. Windows PowerShell commands are shown.

1. Test repository (pinned):
   ```
   git clone https://github.com/pallets/flask
   cd flask
   git checkout 3.1.3
   python -m venv .venv
   .venv\Scripts\activate
   pip install -e . pytest
   ```
2. Build the extension:
   ```
   git clone <<this repository URL>> forge-coder
   cd forge-coder
   npm install
   npm run compile
   ```
3. Start TrueForge in local mode (the script allows the localhost MCP server and keeps its data in `.trueforge-data/`):
   ```
   .\start-trueforge.ps1
   ```
   Open http://localhost:8790.
4. In TrueForge, add a model under **Settings > Models** (see `forge.config.example.json`; keys are entered only in TrueForge). Add a second model from a different provider for the fallback.
5. Start the extension on the Flask folder:
   ```
   code -n --extensionDevelopmentPath="<path>\forge-coder" "<path>\flask"
   ```
6. Copy the token: `Ctrl+Shift+P` > **Forge: Show MCP Connection Info** > **Copy Token**. In TrueForge: **Settings > Connectors**, add an MCP server `forge-editor`, URL `http://127.0.0.1:7777/mcp`, header `Authorization: Bearer <token>`.
7. In TrueForge create two agents with all `forge-editor` tools enabled and the instructions in `agents/instructions.md`: `forge-coder-agent` (main model) and `forge-coder-agent-fallback` (a model from a different provider).
8. In VS Code: `Ctrl+Shift+P` > **Forge: Open Agent Panel**, or select code and press `Ctrl+Alt+K`.

Settings (optional): `forgeCoder.agentName`, `forgeCoder.fallbackAgentName`, `forgeCoder.trueForgeUrl`, `forgeCoder.mcpPort`.

## Switching models
Models live in TrueForge (**Settings > Models**). Change the model of an agent in **Agents > Edit**; the extension does not change. The fallback is the second agent.

## Models used
<<Fill in: each model, where it ran, approximate cost. Example: Gemini (gemini-flash-latest) through TrueForge's google-gemini provider on the free tier, about $0; a local Qwen2.5 3B model through Ollama as a fallback, $0.>>

No API key is stored in this repository.

## Known limitations
- The diff review runs inside the `propose_edit` tool call. TrueForge's own tool-approval events do not drive it yet.
- The syntax check covers Python files only.
- Free-tier models can be rate limited or overloaded; small local models are weak at multi-file edits.
- - **@mentions**: type `@` in the panel to pick a file or symbol (autocomplete). Each mention is read from the workspace and attached to your message within a 12,000-character budget (6,000 per file, 3,500 per symbol); the panel shows what was attached and what was cut by the budget.

## Licence
MIT (see `LICENSE`).