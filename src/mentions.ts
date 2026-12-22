import * as vscode from 'vscode';
import * as path from 'path';

const IGNORE =
  '**/{node_modules,.git,.venv,venv,__pycache__,.tox,.mypy_cache,.pytest_cache,.ruff_cache,dist,build}/**';

// Budgets for context attached from @mentions (about 4 characters per token).
export const MENTION_TOTAL_BUDGET_CHARS = 12000; // about 3k tokens for all mentions together
const FILE_BUDGET_CHARS = 6000;
const SYMBOL_BUDGET_CHARS = 3500;
const MAX_MENTIONS = 6;

export interface MentionResult {
  block: string; // text appended to the message that is sent to the agent
  attached: string[]; // what was attached, for the status line in the panel
  unresolved: string[];
}

export interface Suggestion {
  label: string;
  insert: string;
  kind: 'file' | 'symbol';
}

interface Mention {
  kind: 'file' | 'symbol' | 'auto';
  value: string;
}

function rootPath(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function rel(uri: vscode.Uri): string {
  return path.relative(rootPath() ?? '', uri.fsPath).split(path.sep).join('/');
}

async function readText(uri: vscode.Uri): Promise<string> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
  if (open) {
    return open.getText();
  }
  return new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(uri));
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function looksLikeFile(value: string): boolean {
  return value.includes('/') || /\.[A-Za-z0-9]{1,5}$/.test(value);
}

/** Finds @file:x, @symbol:x and plain @x tokens that start a word (so e-mail addresses are ignored). */
export function parseMentions(text: string): Mention[] {
  const out: Mention[] = [];
  const seen = new Set<string>();
  const re = /(^|\s)@(?:(file|symbol):)?([A-Za-z0-9_./\\-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const kind = (m[2] as 'file' | 'symbol' | undefined) ?? 'auto';
    const value = m[3].replace(/\\/g, '/').replace(/\.+$/, '');
    const key = `${kind}:${value}`;
    if (!value || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({ kind, value });
  }
  return out.slice(0, MAX_MENTIONS);
}

async function findFile(value: string): Promise<vscode.Uri | undefined> {
  const root = rootPath();
  if (!root) {
    return undefined;
  }
  const direct = path.resolve(root, value);
  const relative = path.relative(root, direct);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
    try {
      const stat = await vscode.workspace.fs.stat(vscode.Uri.file(direct));
      if (stat.type === vscode.FileType.File) {
        return vscode.Uri.file(direct);
      }
    } catch {
      // not an exact path: search by file name below
    }
  }
  const base = value.split('/').pop() ?? value;
  const hits = await vscode.workspace.findFiles(`**/${base}`, IGNORE, 30);
  if (hits.length === 0) {
    return undefined;
  }
  const wanted = value.toLowerCase();
  const ranked = hits
    .map((uri) => ({ uri, r: rel(uri) }))
    .sort((a, b) => {
      const aEnds = a.r.toLowerCase().endsWith(wanted) ? 0 : 1;
      const bEnds = b.r.toLowerCase().endsWith(wanted) ? 0 : 1;
      return aEnds - bEnds || a.r.split('/').length - b.r.split('/').length || a.r.localeCompare(b.r);
    });
  return ranked[0].uri;
}

function numbered(lines: string[], from: number, budget: number): { text: string; shown: number } {
  const width = String(from + lines.length).length;
  const out: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = `${String(from + i).padStart(width)} | ${lines[i]}`;
    if (used + l.length + 1 > budget) {
      break;
    }
    out.push(l);
    used += l.length + 1;
  }
  return { text: out.join('\n'), shown: out.length };
}

async function attachFile(uri: vscode.Uri, budget: number): Promise<{ label: string; section: string; chars: number }> {
  const lines = (await readText(uri)).split(/\r?\n/);
  const n = numbered(lines, 1, Math.max(500, budget));
  const r = rel(uri);
  const truncated = n.shown < lines.length;
  const label = `${r} (lines 1-${n.shown} of ${lines.length}${truncated ? ', truncated by the size budget' : ''})`;
  const note = truncated ? `\n[truncated: call read_file with start_line=${n.shown + 1} for the rest]` : '';
  return {
    label,
    section: `### @${r} (lines 1-${n.shown} of ${lines.length}; line numbers are for reference, not part of the file)\n${n.text}${note}`,
    chars: n.text.length,
  };
}

function definitionEnd(lines: string[], start: number): number {
  const indent = (lines[start].match(/^\s*/)?.[0] ?? '').length;
  let end = start;
  for (let i = start + 1; i < lines.length && i - start < 120; i++) {
    const l = lines[i];
    if (l.trim() === '') {
      continue;
    }
    const ind = (l.match(/^\s*/)?.[0] ?? '').length;
    if (ind <= indent && !/^\s*[)\]}]/.test(l)) {
      break;
    }
    end = i;
  }
  return end;
}

async function findDefinitions(name: string): Promise<{ uri: vscode.Uri; line: number }[]> {
  const simple = name.split('.').pop() ?? name;
  const re = new RegExp(`^\\s*(?:async\\s+def|def|class)\\s+${escapeRegex(simple)}\\b`);
  const uris = await vscode.workspace.findFiles('**/*.py', IGNORE, 3000);
  const hits: { uri: vscode.Uri; line: number; r: string }[] = [];
  for (const uri of uris) {
    const lines = (await readText(uri)).split(/\r?\n/);
    lines.forEach((l, i) => {
      if (re.test(l) && hits.length < 12) {
        hits.push({ uri, line: i, r: rel(uri) });
      }
    });
  }
  if (hits.length > 0) {
    // Source files first, tests last.
    hits.sort((a, b) => Number(a.r.startsWith('tests/')) - Number(b.r.startsWith('tests/')) || a.r.localeCompare(b.r));
    return hits.slice(0, 3);
  }
  try {
    const syms =
      (await vscode.commands.executeCommand<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', simple)) ?? [];
    return syms
      .filter((s) => s.name === simple)
      .slice(0, 3)
      .map((s) => ({ uri: s.location.uri, line: s.location.range.start.line }));
  } catch {
    return [];
  }
}

async function attachSymbol(
  name: string,
  budget: number,
): Promise<{ labels: string[]; sections: string[]; chars: number } | undefined> {
  const defs = await findDefinitions(name);
  if (defs.length === 0) {
    return undefined;
  }
  const labels: string[] = [];
  const sections: string[] = [];
  let chars = 0;
  const each = Math.min(SYMBOL_BUDGET_CHARS, Math.max(500, Math.floor(budget / defs.length)));
  for (const d of defs) {
    const lines = (await readText(d.uri)).split(/\r?\n/);
    let from = d.line;
    while (from > 0 && lines[from - 1].trim().startsWith('@')) {
      from--; // include decorators
    }
    const end = Math.min(lines.length - 1, Math.max(definitionEnd(lines, d.line), d.line));
    const n = numbered(lines.slice(from, end + 1), from + 1, each);
    const r = rel(d.uri);
    labels.push(`symbol ${name} (${r}:${from + 1}-${from + n.shown})`);
    sections.push(`### @${name} (${r}, lines ${from + 1}-${from + n.shown})\n${n.text}`);
    chars += n.text.length;
  }
  return { labels, sections, chars };
}

/** Reads every @mention in the text and builds the context block that is sent along with the message. */
export async function resolveMentions(text: string): Promise<MentionResult> {
  const mentions = parseMentions(text);
  const attached: string[] = [];
  const unresolved: string[] = [];
  const sections: string[] = [];
  let used = 0;
  for (const m of mentions) {
    const left = MENTION_TOTAL_BUDGET_CHARS - used;
    if (left < 600) {
      unresolved.push(`@${m.value} (skipped: the ${MENTION_TOTAL_BUDGET_CHARS} character mention budget is used up)`);
      continue;
    }
    let done = false;
    if (m.kind === 'file' || (m.kind === 'auto' && looksLikeFile(m.value))) {
      const uri = await findFile(m.value);
      if (uri) {
        const a = await attachFile(uri, Math.min(FILE_BUDGET_CHARS, left));
        sections.push(a.section);
        attached.push(`file ${a.label}`);
        used += a.chars;
        done = true;
      }
    }
    if (!done && m.kind !== 'file') {
      const s = await attachSymbol(m.value, left);
      if (s) {
        sections.push(...s.sections);
        attached.push(...s.labels);
        used += s.chars;
        done = true;
      }
    }
    if (!done) {
      unresolved.push(`@${m.value}`);
    }
  }
  const block =
    sections.length > 0
      ? `\n\n---\nContext attached from the user's @mentions (already read for you; do not read these lines again unless you need other lines):\n\n${sections.join('\n\n')}\n`
      : '';
  return { block, attached, unresolved };
}

/** Suggestions for the dropdown that opens when the user types @ in the panel. */
export async function suggestMentions(query: string): Promise<Suggestion[]> {
  const q = query.replace(/\\/g, '/').replace(/^(file|symbol):/, '');
  const safe = q.replace(/[^A-Za-z0-9_./-]/g, '');
  const out: Suggestion[] = [];
  const pattern = safe.includes('/') ? `**/${safe}*` : `**/*${safe}*`;
  const files = await vscode.workspace.findFiles(pattern, IGNORE, 40);
  files
    .map(rel)
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
    .slice(0, 8)
    .forEach((r) => out.push({ label: r, insert: `@${r} `, kind: 'file' }));
  if (safe.length >= 2) {
    try {
      const syms =
        (await vscode.commands.executeCommand<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', safe)) ?? [];
      const seen = new Set<string>();
      for (const s of syms) {
        if (seen.has(s.name) || seen.size >= 8) {
          continue;
        }
        seen.add(s.name);
        out.push({
          label: `${s.name}  (${rel(s.location.uri)}:${s.location.range.start.line + 1})`,
          insert: `@${s.name} `,
          kind: 'symbol',
        });
      }
    } catch {
      // the language server is not ready: files are still suggested
    }
  }
  return out;
}