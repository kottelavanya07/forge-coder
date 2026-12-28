import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { exec } from 'child_process';
import { commandBlockReason, evalAutoAccept } from './safety';

const MAX_OUTPUT_CHARS = 6000;
const TIMEOUT_MS = 120000;
const CONFIRM_WAIT_MS = 90000;

// Commands that could change files behind the diff review, publish, install or download code.
const BLOCKED: { re: RegExp; why: string }[] = [
  { re: /(?<![0-9&])>/, why: 'output redirection could write files without review' },
  {
    re: /\b(rm|rmdir|rd|del|erase|mv|move|ren|rename|cp|copy|xcopy|robocopy|mkdir|md|touch|truncate|tee|chmod|chown|sudo)\b/i,
    why: 'file-changing commands are not allowed',
  },
  {
    re: /\b(Remove-Item|Set-Content|Add-Content|Out-File|New-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content)\b/i,
    why: 'file-changing PowerShell commands are not allowed',
  },
  { re: /\bsed\s+-i\b/i, why: 'in-place editing is not allowed' },
  {
    re: /\bgit\s+(push|pull|fetch|reset|clean|checkout|restore|stash|commit|add|merge|rebase|rm|mv)\b/i,
    why: 'this git command changes the repository',
  },
  {
    re: /\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|Invoke-Expression|iex)\b/i,
    why: 'network and script-download commands are not allowed',
  },
  {
    re: /\b(pip|pip3|npm|npx|yarn|pnpm)\s+(install|i|uninstall|add|remove|publish|exec|x)\b/i,
    why: 'installing or publishing packages is not allowed',
  },
  { re: /\b(shutdown|format|diskpart|reg|net|taskkill|kill)\b/i, why: 'system commands are not allowed' },
];

function askUser(cmd: string, signal?: AbortSignal): Promise<'run' | 'deny' | 'timeout'> {
  if (evalAutoAccept()) {
    return Promise.resolve('run');
  }
  return new Promise((resolve) => {
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: 'run' | 'deny' | 'timeout') => {
      if (done) {
        return;
      }
      done = true;
      if (timer) {
        clearTimeout(timer);
      }
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish('deny');
    timer = setTimeout(() => finish('timeout'), CONFIRM_WAIT_MS);
    signal?.addEventListener('abort', onAbort);
    if (signal?.aborted) {
      finish('deny');
      return;
    }
    void vscode.window
      .showWarningMessage(`Forge agent wants to run:  ${cmd}`, 'Run', 'Deny')
      .then((choice) => finish(choice === 'Run' ? 'run' : 'deny'));
  });
}

function execute(cmd: string, root: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // Run like CI does: no leftover Flask settings from the shell VS Code was started from, and UTF-8 output.
    for (const k of Object.keys(env)) {
      if (k.toUpperCase().startsWith('FLASK_')) {
        delete env[k];
      }
    }
    env.PYTHONUTF8 = '1';
    env.PYTHONIOENCODING = 'utf-8';
    const venvBin = [path.join(root, '.venv', 'Scripts'), path.join(root, '.venv', 'bin')].find((p) => fs.existsSync(p));
    if (venvBin) {
      const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
      env[key] = `${venvBin}${path.delimiter}${env[key] ?? ''}`;
      env.VIRTUAL_ENV = path.dirname(venvBin);
    }
    const child = exec(
      cmd,
      { cwd: root, env, timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        signal?.removeEventListener('abort', onAbort);
        const out = (String(stdout) + (stderr ? '\n' + String(stderr) : '')).trim();
        const tail = out.length > MAX_OUTPUT_CHARS ? '...[earlier output cut]\n' + out.slice(-MAX_OUTPUT_CHARS) : out;
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        const note = err?.killed ? ' (stopped: timeout or cancelled)' : '';
        resolve(`exit code ${code}${note}\n${tail || '(no output)'}`);
      },
    );
    const onAbort = () => {
      if (child.pid === undefined) {
        return;
      }
      if (process.platform === 'win32') {
        exec(`taskkill /pid ${child.pid} /T /F`, { windowsHide: true });
      } else {
        child.kill();
      }
    };
    signal?.addEventListener('abort', onAbort);
  });
}

export async function runCommandWithApproval(command: string, signal?: AbortSignal): Promise<string> {
  const cmd = command.trim();
  if (!cmd) {
    throw new Error('Empty command.');
  }
  if (cmd.length > 500) {
    throw new Error('Command is too long (500 characters at most). Run one short command at a time.');
  }
  const modeBlock = commandBlockReason();
  if (modeBlock) {
    return modeBlock;
  }
  const blocked = BLOCKED.find((b) => b.re.test(cmd));
  if (blocked) {
    return (
      `Blocked by Forge Coder safety rules (${blocked.why}). ` +
      `Use propose_edit to change files. Use run_command only for tests and read-only checks such as "pytest tests/test_cli.py -q", "git status --short" or "git diff".`
    );
  }
  const rawRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  // VS Code reports a lowercase drive letter on Windows (c:\...); use the usual uppercase form (C:\...).
  const root = rawRoot ? rawRoot.replace(/^[a-z]:/, (d) => d.toUpperCase()) : undefined;
  if (!root) {
    throw new Error('No folder is open in VS Code.');
  }
  const decision = await askUser(cmd, signal);
  if (decision === 'deny') {
    return 'The user denied this command. It was NOT run. Do not try to run it again; continue without it or ask the user.';
  }
  if (decision === 'timeout') {
    return 'The user did not answer within 90 seconds. The command was NOT run. Tell the user which command you wanted to run and ask them to reply when ready.';
  }
  return execute(cmd, root, signal);
}