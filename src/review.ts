// Forge Coder - diff review for agent edits (v4: queued reviews, no tool timeout).
import * as vscode from 'vscode';
import * as path from 'path';
import { diffLines } from 'diff';
import { checkEditAllowed, currentRunId, evalAutoAccept } from './safety';
import { execFile } from 'child_process';
import * as fs from 'fs';

export interface EditSpec {
  old_text: string;
  new_text: string;
}

interface Hunk {
  index: number;
  oldStart: number;
  oldLines: number;
  startIdx: number;
  removed: string[];
  added: string[];
}

interface Prepared {
  exists: boolean;
  originalRaw: string;
  eol: string;
  original: string;
  proposed: string;
  hunks: Hunk[];
}

const ORIGINAL_SCHEME = 'forge-original';
const PROPOSED_SCHEME = 'forge-proposed';
const WAIT_FOR_DECISION_MS = 25000;
const PENDING = '__forge_pending__';

const virtualDocs = new Map<string, string>();
let counter = 0;

class VirtualProvider implements vscode.TextDocumentContentProvider {
  provideTextDocumentContent(uri: vscode.Uri): string {
    return virtualDocs.get(uri.query) ?? '';
  }
}

interface Snapshot {
  uri: vscode.Uri;
  before: string | null;
  run: number;
}
const undoStack: Snapshot[] = [];

// Files with a review that is still open or queued, and failures the agent has not been told about yet.
const pendingFiles = new Set<string>();
const failureNotes: string[] = [];

export function takeFailureNotes(): string[] {
  return failureNotes.splice(0, failureNotes.length);
}

// Reviews run one at a time so two quick-picks never fight for the screen.
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

export function registerReview(context: vscode.ExtensionContext): void {
  const provider = new VirtualProvider();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(ORIGINAL_SCHEME, provider),
    vscode.workspace.registerTextDocumentContentProvider(PROPOSED_SCHEME, provider),
    vscode.commands.registerCommand('forge-coder.undoLastChange', undoLastChange),
    vscode.commands.registerCommand('forge-coder.revertRun', revertLastRun),
  );
}

export function applyEditSpecs(content: string, edits: EditSpec[]): string {
  let out = content;
  edits.forEach((e, i) => {
    const n = i + 1;
    const oldText = e.old_text.replace(/\r\n/g, '\n');
    const newText = e.new_text.replace(/\r\n/g, '\n');
    if (oldText === '') {
      throw new Error(`Edit ${n}: old_text is empty. Copy the exact existing text you want to replace.`);
    }
    const first = out.indexOf(oldText);
    if (first === -1) {
      throw new Error(
        `Edit ${n}: old_text was not found in the file. Re-read the file and copy the text exactly, including indentation.`,
      );
    }
    if (out.indexOf(oldText, first + 1) !== -1) {
      throw new Error(`Edit ${n}: old_text matches more than once. Include more surrounding lines so it is unique.`);
    }
    out = out.slice(0, first) + newText + out.slice(first + oldText.length);
  });
  return out;
}

function pythonPath(): string {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
  for (const c of [path.join(root, '.venv', 'Scripts', 'python.exe'), path.join(root, '.venv', 'bin', 'python')]) {
    if (fs.existsSync(c)) {
      return c;
    }
  }
  return 'python';
}

/** Short error text if the code is not valid Python; undefined if it is valid (or Python is unavailable). */
export function checkPythonSyntax(code: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = execFile(
      pythonPath(),
      ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'],
      { timeout: 10000 },
      (err, stdout, stderr) => {
        if (!err || (err as NodeJS.ErrnoException).code === 'ENOENT') {
          resolve(undefined);
          return;
        }
        const out = (String(stdout) + String(stderr)).trim();
        resolve(out.split(/\r?\n/).slice(-3).join(' | '));
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(code);
  });
}
/** Groups the changed lines into hunks by walking the line diff, so every hunk knows exactly where it starts. */
export function computeHunks(original: string, proposed: string): Hunk[] {
  const hunks: Hunk[] = [];
  let oldIdx = 0;
  let current: Hunk | undefined;
  const linesOf = (value: string): string[] => {
    const l = value.split('\n');
    if (l[l.length - 1] === '') {
      l.pop();
    }
    return l;
  };
  for (const part of diffLines(original, proposed)) {
    const lines = linesOf(part.value);
    if (part.added || part.removed) {
      if (!current) {
        current = { index: hunks.length, oldStart: oldIdx + 1, oldLines: 0, startIdx: oldIdx, removed: [], added: [] };
        hunks.push(current);
      }
      if (part.removed) {
        current.removed.push(...lines);
        current.oldLines += lines.length;
        oldIdx += lines.length;
      } else {
        current.added.push(...lines);
      }
    } else {
      current = undefined;
      oldIdx += lines.length;
    }
  }
  return hunks;
}

/** Rebuilds the file taking only the accepted hunks; rejected hunks keep the original lines. */
export function applyHunks(original: string, hunks: Hunk[], accepted: Set<number>): string {
  const lines = original.split('\n');
  const out: string[] = [];
  let cursor = 0;
  for (const h of hunks) {
    out.push(...lines.slice(cursor, h.startIdx));
    if (accepted.has(h.index)) {
      out.push(...h.added);
    } else {
      out.push(...lines.slice(h.startIdx, h.startIdx + h.oldLines));
    }
    cursor = h.startIdx + h.oldLines;
  }
  out.push(...lines.slice(cursor));
  return out.join('\n');
}
interface HunkItem extends vscode.QuickPickItem {
  index: number;
}

function describeHunk(h: Hunk): HunkItem {
  const first = (h.added[0] ?? h.removed[0] ?? '').trim().slice(0, 90);
  const where = h.oldLines === 0 ? `after line ${h.startIdx}` : `lines ${h.oldStart}-${h.oldStart + h.oldLines - 1}`;
  return {
    index: h.index,
    label: `Hunk ${h.index + 1} - ${where}`,
    description: `+${h.added.length} -${h.removed.length}`,
    detail: first || '(blank lines)',
    picked: true,
  };
}

function pickHunks(items: HunkItem[], title: string, signal?: AbortSignal): Promise<number[] | undefined> {
  if (evalAutoAccept()) {
    return Promise.resolve(items.map((i) => i.index));
  }
  return new Promise((resolve) => {
    const qp = vscode.window.createQuickPick<HunkItem>();
    qp.canSelectMany = true;
    qp.items = items;
    qp.selectedItems = items;
    qp.title = title;
    qp.placeholder = 'Untick hunks to REJECT them, press Enter to apply the ticked ones. Esc rejects everything.';
    qp.ignoreFocusOut = true;

    let done = false;
    const finish = (value: number[] | undefined) => {
      if (done) {
        return;
      }
      done = true;
      signal?.removeEventListener('abort', onAbort);
      qp.dispose();
      resolve(value);
    };
    const onAbort = () => finish(undefined);

    qp.onDidAccept(() => finish(qp.selectedItems.map((i) => i.index)));
    qp.onDidHide(() => finish(undefined));
    signal?.addEventListener('abort', onAbort);
    if (signal?.aborted) {
      finish(undefined);
      return;
    }
    qp.show();
  });
}

function fullRange(doc: vscode.TextDocument): vscode.Range {
  return new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
}

/** Compute the proposed text and hunks WITHOUT touching anything. Throws on bad edits. */
async function prepare(uri: vscode.Uri, rel: string, edits: EditSpec[]): Promise<Prepared | string> {
  let exists = true;
  let originalRaw = '';
  let eol = '\n';
  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    originalRaw = doc.getText();
    eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
  } catch {
    exists = false;
  }
  const original = originalRaw.replace(/\r\n/g, '\n');

  let proposed: string;
  if (!exists) {
    if (edits.length !== 1 || edits[0].old_text !== '') {
      throw new Error(
        `${rel} does not exist. To create a new file, send exactly one edit with an empty old_text and the full file content in new_text.`,
      );
    }
    proposed = edits[0].new_text.replace(/\r\n/g, '\n');
  } else {
    proposed = applyEditSpecs(original, edits);
  }
  if (proposed === original) {
    return `No change: the proposed text for ${rel} is identical to the current file.`;
  }
  if (/\.pyi?$/.test(rel)) {
    const syntaxError = await checkPythonSyntax(proposed);
    if (syntaxError) {
      throw new Error(
        `This edit would leave ${rel} with a Python syntax error (${syntaxError}). ` +
          `Nothing was shown or written. Check brackets, parentheses and decorators. If old_text contains a line, new_text must contain it too unless you mean to remove it. Propose the corrected edit.`,
      );
    }
  }
  const hunks = computeHunks(original, proposed);
  if (hunks.length === 0) {
    return `No change detected for ${rel}.`;
  }
  return { exists, originalRaw, eol, original, proposed, hunks };
}

/** Show the diff, ask per hunk, apply the accepted ones. Runs inside the review queue. */
async function runReview(uri: vscode.Uri, rel: string, edits: EditSpec[], signal?: AbortSignal): Promise<string> {
  // Re-prepare against the CURRENT file, in case an earlier queued review changed it.
  const prep = await prepare(uri, rel, edits);
  if (typeof prep === 'string') {
    return prep;
  }
  const { exists, originalRaw, eol, original, proposed, hunks } = prep;

  const id = `${++counter}`;
  virtualDocs.set(`${id}-a`, original);
  virtualDocs.set(`${id}-b`, proposed);
  const left = vscode.Uri.from({ scheme: ORIGINAL_SCHEME, path: `/${rel}`, query: `${id}-a` });
  const right = vscode.Uri.from({ scheme: PROPOSED_SCHEME, path: `/${rel}`, query: `${id}-b` });
  await vscode.commands.executeCommand('vscode.diff', left, right, `Forge: ${rel} (current vs proposed)`, {
    preview: false,
    preserveFocus: true,
  });
  void vscode.window.showInformationMessage(`Forge Coder: review the proposed change to ${rel}`);

  const picked = await pickHunks(
    hunks.map(describeHunk),
    `Forge proposes ${hunks.length} change${hunks.length === 1 ? '' : 's'} to ${rel}`,
    signal,
  );
  if (signal?.aborted) {
    return `Cancelled before anything was written. ${rel} is unchanged.`;
  }
  if (!picked || picked.length === 0) {
    return `The user rejected all ${hunks.length} hunk(s). ${rel} is unchanged. Do not retry the same edit; ask what they want instead.`;
  }

  const accepted = new Set(picked);
  const finalLf = accepted.size === hunks.length ? proposed : applyHunks(original, hunks, accepted);
  const finalText = eol === '\r\n' ? finalLf.replace(/\n/g, '\r\n') : finalLf;

  const edit = new vscode.WorkspaceEdit();
  if (!exists) {
    edit.createFile(uri, { ignoreIfExists: true });
    edit.insert(uri, new vscode.Position(0, 0), finalText);
  } else {
    const doc = await vscode.workspace.openTextDocument(uri);
    edit.replace(uri, fullRange(doc), finalText);
  }
  if (signal?.aborted) {
    return `Cancelled before anything was written. ${rel} is unchanged.`;
  }
  if (!(await vscode.workspace.applyEdit(edit))) {
    throw new Error(`VS Code could not apply the edit to ${rel}. Nothing was changed.`);
  }
  const saved = await vscode.workspace.openTextDocument(uri);
  await saved.save();
  await vscode.window.showTextDocument(saved, { preview: false, preserveFocus: true });
  undoStack.push({ uri, before: exists ? originalRaw : null, run: currentRunId() });

  const rejected = hunks.filter((h) => !accepted.has(h.index));
  let msg = `Applied ${accepted.size} of ${hunks.length} hunk(s) to ${rel} and saved the file.`;
  if (rejected.length) {
    msg +=
      ` The user REJECTED: ` +
      rejected
        .map((h) => `hunk ${h.index + 1} (around line ${h.oldStart}: ${(h.added[0] ?? h.removed[0] ?? '').trim().slice(0, 60)})`)
        .join('; ') +
      '. Do not re-propose those.';
  }
  return msg;
}

/** Entry point used by the propose_edit tool. */
export async function proposeEdit(
  uri: vscode.Uri,
  rel: string,
  edits: EditSpec[],
  signal?: AbortSignal,
): Promise<string> {
  // Validate right away so the agent gets immediate errors for bad edits.
  const refusal = checkEditAllowed(rel, edits.length);
  if (refusal) {
    throw new Error(refusal);
  }
  const first = await prepare(uri, rel, edits);
  if (typeof first === 'string') {
    return first;
  }

  if (pendingFiles.has(rel)) {
    throw new Error(
      `A review for ${rel} is still open or queued. Wait for the user to finish it, then call read_file on ${rel} again before proposing another edit to that file.`,
    );
  }
  pendingFiles.add(rel);
  const decision = enqueue(async () => {
    try {
      return await runReview(uri, rel, edits, signal);
    } finally {
      pendingFiles.delete(rel);
    }
  }).catch((e) => {
    const m = e instanceof Error ? e.message : String(e);
    void vscode.window.showErrorMessage(`Forge Coder: ${m}`);
    failureNotes.push(
      `NOTE: your earlier propose_edit for ${rel} FAILED after you were told it was pending: ${m} The file was NOT changed. Re-read it with read_file and send the edit again.`,
    );
    return `Error: ${m}`;
  });

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(PENDING), WAIT_FOR_DECISION_MS);
  });
  const result = await Promise.race([decision, timeout]);
  if (timer) {
    clearTimeout(timer);
  }
  if (result === PENDING) {
    return (
      `The diff for ${rel} is open in VS Code and is waiting for the user to accept or reject each hunk. ` +
      `The file is NOT changed yet; it changes only if the user accepts. ` +
      `Do not propose the same change again. Continue with your other edits, then tell the user which files are waiting for their review.`
    );
  }
  return result;
}

export async function undoLastChange(): Promise<void> {
  const last = undoStack.pop();
  if (!last) {
    void vscode.window.showInformationMessage('Forge Coder: nothing to undo.');
    return;
  }
  const edit = new vscode.WorkspaceEdit();
  if (last.before === null) {
    edit.deleteFile(last.uri, { ignoreIfNotExists: true });
  } else {
    const doc = await vscode.workspace.openTextDocument(last.uri);
    edit.replace(last.uri, fullRange(doc), last.before);
  }
  await vscode.workspace.applyEdit(edit);
  if (last.before !== null) {
    const doc = await vscode.workspace.openTextDocument(last.uri);
    await doc.save();
  }
  void vscode.window.showInformationMessage(`Forge Coder: undid the last agent change to ${path.basename(last.uri.fsPath)}.`);
}


/** Restores every file the agent changed in its last run (a run is one request in the panel, or one inline edit). */
export async function revertLastRun(): Promise<void> {
  if (undoStack.length === 0) {
    void vscode.window.showInformationMessage('Forge Coder: nothing to revert.');
    return;
  }
  const run = undoStack[undoStack.length - 1].run;
  const items = undoStack.filter((s) => s.run === run);
  const names = [...new Set(items.map((s) => path.basename(s.uri.fsPath)))].join(', ');
  const choice = await vscode.window.showWarningMessage(
    `Revert everything the agent changed in its last run? (${items.length} change(s): ${names})`,
    { modal: true },
    'Revert',
  );
  if (choice !== 'Revert') {
    return;
  }
  for (let i = undoStack.length - 1; i >= 0; i--) {
    if (undoStack[i].run !== run) {
      continue;
    }
    const snap = undoStack.splice(i, 1)[0];
    const edit = new vscode.WorkspaceEdit();
    if (snap.before === null) {
      edit.deleteFile(snap.uri, { ignoreIfNotExists: true });
    } else {
      const doc = await vscode.workspace.openTextDocument(snap.uri);
      edit.replace(snap.uri, fullRange(doc), snap.before);
    }
    await vscode.workspace.applyEdit(edit);
    if (snap.before !== null) {
      const doc = await vscode.workspace.openTextDocument(snap.uri);
      await doc.save();
    }
  }
  void vscode.window.showInformationMessage(`Forge Coder: reverted ${items.length} change(s) from the last run.`);
}