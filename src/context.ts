import * as vscode from 'vscode';
import * as path from 'path';

const IGNORE =
  '**/{node_modules,.git,.venv,venv,__pycache__,.tox,.mypy_cache,.pytest_cache,.ruff_cache,dist,build}/**';
const SEARCH_GLOB = '**/*.{py,pyi,rst,md,toml,cfg,ini,html,js,ts,json,yaml,yml}';

// Context budgets (about 4 characters per token).
export const SEARCH_BUDGET_CHARS = 6000; // ~1.5k tokens per search result
export const REPO_MAP_BUDGET_CHARS = 12000; // ~3k tokens for the whole map

function rootPath(): string {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new Error('No folder is open in VS Code. Open the repository folder first.');
  }
  return folder.uri.fsPath;
}

function rel(uri: vscode.Uri): string {
  return path.relative(rootPath(), uri.fsPath).split(path.sep).join('/');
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

interface Hit {
  line: number;
  text: string;
  terms: number;
}

/** Search, then rank FILES by relevance and return a size-limited summary. */
export async function searchRanked(query: string, isRegex: boolean | undefined, glob: string | undefined): Promise<string> {
  const terms = isRegex ? [query] : query.split(/\s+/).filter((t) => t.length > 0);
  if (terms.length === 0) {
    return 'Empty query.';
  }
  const regexes = terms.map((t) => new RegExp(isRegex ? t : escapeRegex(t), 'i'));
  const uris = await vscode.workspace.findFiles(glob ?? SEARCH_GLOB, IGNORE, 3000);

  const files: { rel: string; score: number; hits: Hit[]; total: number }[] = [];
  for (const uri of uris) {
    const lines = (await readText(uri)).split(/\r?\n/);
    const present = new Set<number>();
    const hits: Hit[] = [];
    let total = 0;
    lines.forEach((l, i) => {
      let n = 0;
      regexes.forEach((r, k) => {
        if (r.test(l)) {
          n++;
          present.add(k);
        }
      });
      if (n > 0) {
        total++;
        hits.push({ line: i + 1, text: l.trim().slice(0, 160), terms: n });
      }
    });
    if (total === 0) {
      continue;
    }
    const r = rel(uri);
    // Relevance: distinct query terms present, how often, and where the file lives.
    let score = present.size * 3 + Math.log2(1 + total);
    if (r.startsWith('src/')) {
      score += 2;
    } else if (r.startsWith('tests/') || r.startsWith('docs/')) {
      score += 1;
    }
    if (/^(CHANGES|changelog)/i.test(path.basename(r))) {
      score -= 3;
    }
    hits.sort((a, b) => b.terms - a.terms || a.line - b.line);
    files.push({ rel: r, score, hits: hits.slice(0, 3), total });
  }
  if (files.length === 0) {
    return `No matches for "${query}".`;
  }
  files.sort((a, b) => b.score - a.score);

  const header = `Files ranked by relevance for: ${terms.join(', ')} (result budget ${SEARCH_BUDGET_CHARS} chars)`;
  const out: string[] = [header];
  let used = header.length;
  let shown = 0;
  for (const f of files) {
    const block = [`${f.rel}  [score ${f.score.toFixed(1)}, ${f.total} matching lines]`, ...f.hits.map((h) => `  ${h.line}: ${h.text}`)].join('\n');
    if (used + block.length > SEARCH_BUDGET_CHARS) {
      break;
    }
    out.push(block);
    used += block.length + 1;
    shown++;
  }
  const omitted = files.length - shown;
  if (omitted > 0) {
    out.push(`... ${omitted} lower-ranked file(s) left out by the size budget. Narrow the query or pass a glob.`);
  }
  return out.join('\n');
}

/** Compact map: each Python file with its top-level classes and functions, within a size budget. */
export async function repoMap(folder?: string): Promise<string> {
  const base = (folder ?? 'src').replace(/\\/g, '/').replace(/\/+$/, '');
  const uris = (await vscode.workspace.findFiles(`${base}/**/*.py`, IGNORE, 500)).sort((a, b) =>
    a.fsPath.localeCompare(b.fsPath),
  );
  const header = `Repository map of ${base}/ (budget ${REPO_MAP_BUDGET_CHARS} chars). Format: path (lines): top-level names`;
  const out: string[] = [header];
  let used = header.length;
  let shown = 0;
  for (const uri of uris) {
    const lines = (await readText(uri)).split(/\r?\n/);
    const names: string[] = [];
    for (const l of lines) {
      const m = /^(?:async\s+def|def|class)\s+([A-Za-z_]\w*)/.exec(l);
      if (m) {
        names.push(m[1]);
      }
    }
    let entry = `${rel(uri)} (${lines.length}): ${names.join(', ')}`;
    if (entry.length > 400) {
      entry = entry.slice(0, 400) + '...';
    }
    if (used + entry.length > REPO_MAP_BUDGET_CHARS) {
      break;
    }
    out.push(entry);
    used += entry.length + 1;
    shown++;
  }
  if (shown < uris.length) {
    out.push(`... ${uris.length - shown} more file(s) left out by the size budget. Pass a narrower folder.`);
  }
  const tests = (await vscode.workspace.findFiles('tests/**/*.py', IGNORE, 500)).length;
  const docs = (await vscode.workspace.findFiles('docs/**/*.rst', IGNORE, 500)).length;
  out.push(`Other areas: tests/ has ${tests} Python files, docs/ has ${docs} .rst files (use list_files to see names).`);
  return out.join('\n');
}