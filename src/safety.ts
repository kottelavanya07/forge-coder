import * as vscode from 'vscode';

// Permission layer for the agent: what it may read, change or run, and how much it may change in one run.

export type PermissionMode = 'read-only' | 'edits-only' | 'edits-and-commands';

export interface Limits {
  maxFilesPerRun: number;
  maxEditsPerCall: number;
}

/** Files the agent may never change (relative to the workspace folder). */
export const DEFAULT_PROTECTED_PATHS: string[] = [
  '.git/**',
  '.env',
  '.env.*',
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  '**/*.lock',
  '.vscode/**',
  '.github/workflows/**',
  'agents/**',
  'LICENSE',
];

/** Files the agent may not even read, so secrets never reach a model. */
const SECRET_FILE_PATTERNS = ['.env', '.env.*', '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/id_rsa*', '**/id_ed25519*'];
const HARMLESS_SUFFIXES = ['.example', '.sample', '.template'];

export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp('^' + re + '$', 'i');
}

function normalise(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

function matchesAny(rel: string, patterns: string[]): boolean {
  const r = normalise(rel);
  return patterns.some((p) => globToRegExp(p).test(r));
}

export function isProtected(rel: string, patterns: string[] = DEFAULT_PROTECTED_PATHS): boolean {
  return matchesAny(rel, patterns);
}

export function isSecretFile(rel: string): boolean {
  const r = normalise(rel).toLowerCase();
  if (HARMLESS_SUFFIXES.some((s) => r.endsWith(s))) {
    return false;
  }
  return matchesAny(r, SECRET_FILE_PATTERNS);
}

export function editsAllowed(mode: PermissionMode): boolean {
  return mode !== 'read-only';
}

export function commandsAllowed(mode: PermissionMode): boolean {
  return mode === 'edits-and-commands';
}

// ---- per-run bookkeeping: a "run" is one request in the panel (or one inline edit) ----

let runId = 0;
let runFiles = new Set<string>();

export function beginRun(): void {
  runId++;
  runFiles = new Set<string>();
}

export function currentRunId(): number {
  return runId;
}

/** Returns a message for the agent if the edit must be refused, otherwise undefined (and counts the file for this run). */
export function checkEdit(
  rel: string,
  editCount: number,
  mode: PermissionMode,
  patterns: string[],
  limits: Limits,
): string | undefined {
  const r = normalise(rel);
  if (!editsAllowed(mode)) {
    return `Edits are switched off (permission mode "${mode}"). Do not try to change files; explain what you would change and tell the user.`;
  }
  if (isProtected(r, patterns) || isSecretFile(r)) {
    return `${r} is a protected path. Agents may not change it. Do not try again; tell the user.`;
  }
  if (editCount > limits.maxEditsPerCall) {
    return `Too many edits in one call (${editCount}; the limit is ${limits.maxEditsPerCall}). Split the change into smaller calls.`;
  }
  if (!runFiles.has(r) && runFiles.size >= limits.maxFilesPerRun) {
    return `Per-run limit reached: ${limits.maxFilesPerRun} files were already proposed in this run. Stop and tell the user what is left to do.`;
  }
  runFiles.add(r);
  return undefined;
}

// ---- settings (read when needed, so changes apply immediately) ----

function setting<T>(name: string, fallback: T): T {
  try {
    return vscode.workspace.getConfiguration('forgeCoder').get<T>(name, fallback);
  } catch {
    return fallback;
  }
}

export function permissionMode(): PermissionMode {
  const m = setting<string>('permissionMode', 'edits-and-commands');
  return m === 'read-only' || m === 'edits-only' ? m : 'edits-and-commands';
}

export function checkEditAllowed(rel: string, editCount: number): string | undefined {
  const limits: Limits = {
    maxFilesPerRun: Math.max(1, setting<number>('maxFilesPerRun', 8)),
    maxEditsPerCall: Math.max(1, setting<number>('maxEditsPerCall', 20)),
  };
  return checkEdit(rel, editCount, permissionMode(), setting<string[]>('protectedPaths', DEFAULT_PROTECTED_PATHS), limits);
}

export function commandBlockReason(): string | undefined {
  const mode = permissionMode();
  if (commandsAllowed(mode)) {
    return undefined;
  }
  return `Commands are switched off (permission mode "${mode}"). Do not try to run commands; tell the user which command you wanted to run.`;
}

/** Evaluation mode: edits are applied and commands run WITHOUT asking. Only for automatic test runs. */
export function evalAutoAccept(): boolean {
  return setting<boolean>('evalAutoAccept', false);
}