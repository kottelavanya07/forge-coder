// Forge Coder — local MCP server that exposes editor capabilities to TrueForge.
// TrueForge connects to http://127.0.0.1:<port>/mcp with "Authorization: Bearer <token>".
// Step 1 tools are read-only: list_files, read_file, search_code, find_symbol, outline_file.
// Write tools (propose_edit, run_command) come in the next step, behind TrueForge tool approval.

import * as vscode from 'vscode';
import * as path from 'path';
import * as http from 'http';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import express from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { proposeEdit, takeFailureNotes } from './review';
import { runCommandWithApproval } from './commands';
import { beginRun, evalAutoAccept, isSecretFile } from './safety';
import { registerReview } from './review';
import { searchRanked, repoMap } from './context';
const MAX_OUTPUT_CHARS = 20000;

// Read-only calls allowed in a row before the agent must start editing (keeps runs short and cheap).
const MAX_READ_CALLS = 16;
let readCalls = 0;
let lastCallAt = 0;

/** Evaluation mode: called between tasks so each task starts with fresh per-run counters. */
export function resetEvalState(): void {
  readCalls = 0;
  lastCallAt = 0;
  beginRun();
}
const DEFAULT_READ_LINES = 400;
const IGNORE_GLOB =
  '**/{node_modules,.git,.venv,venv,__pycache__,.tox,.mypy_cache,.pytest_cache,.ruff_cache,dist,build}/**';
const SEARCH_GLOB = '**/*.{py,pyi,rst,md,txt,toml,cfg,ini,html,jinja,js,ts,json,yaml,yml}';

type ToolResult = {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
};

export interface McpHandle {
  url: string;
  token: string;
  dispose(): void;
}

// ---------- helpers ----------

function workspaceRoot(): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new Error('No folder is open in VS Code. Open the repository folder first.');
  }
  return folder.uri;
}

/** Resolve a workspace-relative path and refuse anything that escapes the workspace. */
function resolveInWorkspace(relPath: string): vscode.Uri {
  const root = workspaceRoot().fsPath;
  const abs = path.resolve(root, relPath);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path is outside the workspace: ${relPath}`);
  }
  const relPosix = rel.split(path.sep).join('/');
  if (isSecretFile(relPosix)) {
    throw new Error(`${relPosix} looks like a secret file (keys, passwords, .env). Agents may not read or change it.`);
  }
  return vscode.Uri.file(abs);
}

function toRel(uri: vscode.Uri): string {
  return path.relative(workspaceRoot().fsPath, uri.fsPath).split(path.sep).join('/');
}

/** Prefer the editor's in-memory text (includes unsaved edits), fall back to disk. */
async function readText(uri: vscode.Uri): Promise<string> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
  if (open) {
    return open.getText();
  }
  const bytes = await vscode.workspace.fs.readFile(uri);
  return new TextDecoder('utf-8').decode(bytes);
}

function text(s: string): ToolResult {
  const out =
    s.length > MAX_OUTPUT_CHARS
      ? s.slice(0, MAX_OUTPUT_CHARS) +
        `\n... [truncated: ${s.length - MAX_OUTPUT_CHARS} more characters, narrow your request]`
      : s;
  return { content: [{ type: 'text', text: out }] };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------- tool implementations ----------

async function listFiles(glob: string | undefined, max: number | undefined): Promise<ToolResult> {
  const uris = await vscode.workspace.findFiles(glob ?? '**/*', IGNORE_GLOB, max ?? 500);
  const paths = uris.map(toRel).sort();
  return text(paths.length ? `${paths.length} files:\n${paths.join('\n')}` : 'No files matched.');
}

async function readFile(p: string, start?: number, end?: number): Promise<ToolResult> {
  const uri = resolveInWorkspace(p);
  const lines = (await readText(uri)).split(/\r?\n/);
  const from = Math.max(1, start ?? 1);
  const to = Math.min(lines.length, end ?? from + DEFAULT_READ_LINES - 1);
  const width = String(to).length;
  const body = lines
    .slice(from - 1, to)
    .map((l, i) => `${String(from + i).padStart(width)} | ${l}`)
    .join('\n');
  const more = to < lines.length ? `\n[showing lines ${from}-${to}; call again with start_line=${to + 1} for more]` : '';
  return text(`${toRel(uri)} (${lines.length} lines total)\n${body}${more}`);
}

async function searchCode(
  query: string,
  isRegex: boolean | undefined,
  glob: string | undefined,
  maxResults: number | undefined,
): Promise<ToolResult> {
  const limit = maxResults ?? 50;
  const re = new RegExp(isRegex ? query : escapeRegex(query), 'i');
  const uris = await vscode.workspace.findFiles(glob ?? SEARCH_GLOB, IGNORE_GLOB, 3000);
  const hits: string[] = [];
  const filesWithHits = new Set<string>();
  for (const uri of uris.sort((a, b) => a.fsPath.localeCompare(b.fsPath))) {
    const lines = (await readText(uri)).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        const rel = toRel(uri);
        filesWithHits.add(rel);
        if (hits.length < limit) {
          hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
        }
      }
    }
  }
  if (!hits.length) {
    return text(`No matches for "${query}".`);
  }
  const extra = filesWithHits.size > 0 && hits.length >= limit ? ` (stopped at ${limit} lines)` : '';
  return text(`Matches in ${filesWithHits.size} files${extra}:\n${hits.join('\n')}`);
}

async function findSymbol(name: string): Promise<ToolResult> {
  // 1) Ask the language server (works when the Python extension is active).
  let results: string[] = [];
  try {
    const syms =
      (await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
        'vscode.executeWorkspaceSymbolProvider',
        name,
      )) ?? [];
    results = syms
      .filter((s) => s.name === name || s.name.endsWith(`.${name}`))
      .slice(0, 30)
      .map(
        (s) =>
          `${vscode.SymbolKind[s.kind]} ${s.name} — ${toRel(s.location.uri)}:${s.location.range.start.line + 1}` +
          (s.containerName ? ` (in ${s.containerName})` : ''),
      );
  } catch {
    // ignore and fall back
  }
  // 2) Fallback: plain-text definition search for Python.
  if (!results.length) {
    const re = new RegExp(`^\\s*(async\\s+def|def|class)\\s+${escapeRegex(name)}\\b`);
    const uris = await vscode.workspace.findFiles('**/*.py', IGNORE_GLOB, 3000);
    for (const uri of uris) {
      const lines = (await readText(uri)).split(/\r?\n/);
      lines.forEach((l, i) => {
        if (re.test(l)) {
          results.push(`${l.trim().split(/[\s(:]/)[0]} ${name} — ${toRel(uri)}:${i + 1}`);
        }
      });
    }
  }
  return text(results.length ? results.join('\n') : `No definition found for "${name}".`);
}

async function outlineFile(p: string): Promise<ToolResult> {
  const uri = resolveInWorkspace(p);
  const lines = (await readText(uri)).split(/\r?\n/);
  const out: string[] = [];
  const re = /^(\s*)(async\s+def|def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\([^)]*\)?)?/;
  lines.forEach((l, i) => {
    const m = re.exec(l);
    if (m) {
      out.push(`${String(i + 1).padStart(5)} ${m[1]}${m[2]} ${m[3]}${m[4] ?? ''}`);
    }
  });
  return text(`${toRel(uri)} (${lines.length} lines)\n${out.join('\n') || '(no classes or functions found)'}`);
}

// ---------- MCP wiring ----------

function buildServer(log: vscode.OutputChannel): McpServer {
  const server = new McpServer({ name: 'forge-editor', version: '0.1.0' });

  const run = async (name: string, args: unknown, fn: () => Promise<ToolResult>): Promise<ToolResult> => {
    log.appendLine(`[tool] ${name} ${JSON.stringify(args)}`);
    try {
      const now = Date.now();
      if (now - lastCallAt > 1800000) {
        readCalls = 0;
      }
      lastCallAt = now;
      if (name === 'propose_edit') {
        readCalls = 0;
      } else if (name !== 'run_command') {
        readCalls++;
        if (readCalls > MAX_READ_CALLS) {
          return {
            content: [
              {
                type: 'text',
                text:
                  'Read budget reached: you have used ' +
                  MAX_READ_CALLS +
                  ' read-only calls without editing. Stop exploring. Make your propose_edit calls now with what you already know (one call per file: implementation, registration, tests, docs).',
              },
            ],
          };
        }
      }
      const result = await fn();
      const notes = takeFailureNotes();
      if (notes.length > 0) {
        result.content.unshift({ type: 'text', text: notes.join('\n') + '\n---' });
      }
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.appendLine(`[tool] ${name} failed: ${msg}`);
      return { content: [{ type: 'text', text: `Error: ${msg}` }], isError: true };
    }
  };

  server.registerTool(
    'list_files',
    {
      description:
        'List files in the open workspace. Use a glob like "src/**/*.py" to narrow it. Ignores .git, .venv, node_modules and caches.',
      inputSchema: {
        glob: z.string().optional().describe('Glob relative to the workspace root, e.g. "src/**/*.py"'),
        max: z.number().int().positive().optional().describe('Maximum files to return (default 500)'),
      },
    },
    async (args) => run('list_files', args, () => listFiles(args.glob, args.max)),
  );

  server.registerTool(
    'read_file',
    {
      description:
        'Read a file with line numbers. Read only the line range you need; at most 400 lines are returned per call.',
      inputSchema: {
        path: z.string().describe('Workspace-relative path, e.g. "src/flask/cli.py"'),
        start_line: z.number().int().positive().optional(),
        end_line: z.number().int().positive().optional(),
      },
    },
    async (args) => run('read_file', args, () => readFile(args.path, args.start_line, args.end_line)),
  );

  server.registerTool(
    'search_code',
    {
      description:
        'Case-insensitive text search across the workspace. Returns "path:line: text" for each match. Use this to discover which files are relevant before reading them.',
      inputSchema: {
        query: z.string().describe('Text to find (or a regex if is_regex is true)'),
        is_regex: z.boolean().optional(),
        glob: z.string().optional().describe('Limit the search to matching files, e.g. "tests/**/*.py"'),
        max_results: z.number().int().positive().optional().describe('Default 50'),
      },
    },
    async (args) =>
      run('search_code', args, async () => text(await searchRanked(args.query, args.is_regex, args.glob))),  );

  server.registerTool(
    'find_symbol',
    {
      description:
        'Find where a function or class is defined. Always use this before editing a symbol, to confirm it exists.',
      inputSchema: { name: z.string().describe('Exact symbol name, e.g. "get_debug_flag"') },
    },
    async (args) => run('find_symbol', args, () => findSymbol(args.name)),
  );

  server.registerTool(
    'outline_file',
    {
      description: 'Show the classes and functions in a file with their line numbers, without reading the whole file.',
      inputSchema: { path: z.string().describe('Workspace-relative path') },
    },
    async (args) => run('outline_file', args, () => outlineFile(args.path)),
  );
  server.registerTool(
    'propose_edit',
    {
      description:
        'Change a file. Sends search/replace edits; the user sees a diff and accepts or rejects each hunk, and only accepted hunks are written. ' +
        'Each old_text must match the current file exactly once (copy it from read_file, without the line-number prefix). ' +
        'To create a new file, send one edit with an empty old_text and the whole content in new_text. ' +
        'This is the ONLY way to change files. Read the file first, make small precise edits, and check the result message to see which hunks were applied.',
      inputSchema: {
        path: z.string().describe('Workspace-relative path, e.g. "src/flask/helpers.py"'),
        edits: z
          .array(
            z.object({
              old_text: z.string().describe('Exact existing text to replace (empty only when creating a new file)'),
              new_text: z.string().describe('Replacement text'),
            }),
          )
          .min(1),
      },
    },
    async (args, extra) =>
      run('propose_edit', { path: args.path, edits: args.edits.length }, async () => {
        const uri = resolveInWorkspace(args.path);
        return text(await proposeEdit(uri, toRel(uri), args.edits, extra.signal));
      }),
  );
    server.registerTool(
    'repo_map',
    {
      description:
        'Compact, size-limited map of the repository: each Python file under src/ (or a chosen folder) with its top-level classes and functions. Call this FIRST to decide which files to read.',
      inputSchema: { folder: z.string().optional().describe('Folder to map, e.g. "src" (default) or "tests"') },
    },
    async (args) => run('repo_map', args, async () => text(await repoMap(args.folder))),
  );
  server.registerTool(
    'run_command',
    {
      description:
        'Run ONE shell command in the workspace root (the Python virtual environment .venv is on PATH). The user must click Run before it executes. ' +
        'Use it to run tests, for example "pytest tests/test_cli.py -q", and for read-only checks such as "git status --short" or "git diff". ' +
        'It cannot change files: use propose_edit for that. Only the last 6000 characters of output are returned. ' +
        'Run tests only after every propose_edit result says the edits were applied.',
      inputSchema: { command: z.string().describe('The exact command line, for example "pytest tests/test_cli.py -q"') },
    },
    async (args, extra) =>
      run('run_command', args, async () => text(await runCommandWithApproval(args.command, extra.signal))),
  );

  return server;
}

export async function startMcpServer(
  context: vscode.ExtensionContext,
  log: vscode.OutputChannel,
): Promise<McpHandle> {
  // A stable token, so the TrueForge connector setting keeps working across restarts.
  let token = context.globalState.get<string>('forge.mcpToken');
  if (!token) {
    token = crypto.randomBytes(24).toString('hex');
    await context.globalState.update('forge.mcpToken', token);
  }
  const port = vscode.workspace.getConfiguration('forgeCoder').get<number>('mcpPort', 7777);

  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // Only TrueForge, holding the token, may call the tools.
  app.use('/mcp', (req, res, next) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  });

  // Stateless Streamable HTTP: a fresh server + transport per request.
  app.post('/mcp', async (req, res) => {
    const server = buildServer(log);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      log.appendLine(`[mcp] request failed: ${e instanceof Error ? e.stack : String(e)}`);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    }
  });

  const evalFile = path.join(os.tmpdir(), 'forge-coder-eval.json');
  if (evalAutoAccept()) {
    // Evaluation mode only: lets the evaluation script find this server and reset the counters between tasks.
    fs.writeFileSync(evalFile, JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, token }));
  }
  app.post('/eval/reset', (req, res) => {
    if (!evalAutoAccept() || req.headers.authorization !== `Bearer ${token}`) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    resetEvalState();
    res.json({ ok: true });
  });

  const notAllowed = (_req: express.Request, res: express.Response) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  };
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);

  const httpServer = await new Promise<http.Server>((resolve, reject) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
    s.on('error', (err: NodeJS.ErrnoException) => {
      reject(
        err.code === 'EADDRINUSE'
          ? new Error(`Port ${port} is already in use. Close the other window or change the "forgeCoder.mcpPort" setting.`)
          : err,
      );
    });
  });

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    dispose: () => {
      httpServer.close();
      try {
        fs.unlinkSync(evalFile);
      } catch {
        // the file may not exist
      }
    },
  };
}
