// Evaluation harness for Forge Coder.
//
// For every task in eval/tasks.json it resets the test repository, sends the instruction to the TrueForge agent
// (the extension runs the tools in "evaluation mode": edits are applied and commands run without asking), then runs
// a check script and the existing tests, and records success, latency, tool calls, model requests, tokens and cost.
//
//   npm run eval -- --repo C:\path\to\flask --baseline          no model: checks the tasks and their checks
//   npm run eval -- --repo C:\path\to\flask --only t01,t02 --note "gemini-flash-latest"
import { TrueForge } from '@truefoundry/trueforge-sdk';
import { exec } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) {
      continue;
    }
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.repo || args.repo === true) {
  console.error(
    'Usage: npm run eval -- --repo <path to the flask folder> [--baseline] [--only t01,t02] [--limit N] [--agent name] [--base-url url] [--timeout seconds] [--note text]',
  );
  process.exit(2);
}
const repo = path.resolve(String(args.repo));
const agentName = String(args.agent || 'forge-coder-agent');
const baseUrl = String(args['base-url'] || 'http://localhost:8790');
const timeoutS = Number(args.timeout || 600);
const testFiles = String(args.tests || 'tests/test_helpers.py tests/test_config.py tests/test_cli.py tests/test_blueprints.py');
const tasksPath = path.resolve(String(args.tasks || path.join(here, 'tasks.json')));

function runEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.toUpperCase().startsWith('FLASK_')) {
      delete env[k];
    }
  }
  env.PYTHONUTF8 = '1';
  env.PYTHONIOENCODING = 'utf-8';
  const bin = [path.join(repo, '.venv', 'Scripts'), path.join(repo, '.venv', 'bin')].find((p) => fs.existsSync(p));
  if (bin) {
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    env[key] = bin + path.delimiter + (env[key] ?? '');
    env.VIRTUAL_ENV = path.dirname(bin);
  }
  return env;
}
const env = runEnv();

function sh(cmd, timeoutMs = 600000) {
  return new Promise((resolve) => {
    exec(cmd, { cwd: repo, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: (String(stdout) + String(stderr)).trim() });
    });
  });
}

async function resetRepo() {
  await sh('git checkout -- .');
  await sh('git clean -fd');
  const s = await sh('git status --porcelain');
  if (s.out) {
    throw new Error('The test repository is not clean after a reset:\n' + s.out);
  }
}

const checkCommand = (task) => `python "${path.join(here, 'checks', task.check)}"`;

// ---------- baseline: no model needed ----------
async function baseline(tasks) {
  console.log('Baseline (no model): every task check must FAIL on a clean repository, and the regression tests must PASS.\n');
  let bad = 0;
  await resetRepo();
  const t = await sh(`python -m pytest ${testFiles} -q -x`);
  console.log(`regression tests on a clean repo: ${t.code === 0 ? 'pass' : 'FAIL'}`);
  if (t.code !== 0) {
    bad++;
    console.log(t.out.split('\n').slice(-15).join('\n'));
  }
  for (const task of tasks) {
    await resetRepo();
    const c = await sh(checkCommand(task));
    const ok = c.code !== 0;
    console.log(`${task.id}  check fails on a clean repo: ${ok ? 'yes (good)' : 'NO (this check is not meaningful)'}`);
    if (!ok) {
      bad++;
    }
  }
  console.log(bad === 0 ? '\nBaseline OK: the tasks and checks are ready.' : `\n${bad} problem(s) found.`);
  process.exit(bad === 0 ? 0 : 1);
}

// ---------- reference run: no model needed ----------
async function reference(tasks) {
  console.log('Reference run (no model): a known-correct solution is applied to each task, then its check and the regression tests run.');
  console.log('These are NOT agent results. They prove that every check can pass and that a correct change keeps the tests green.\n');
  let bad = 0;
  for (const task of tasks) {
    await resetRepo();
    const a = await sh(`python "${path.join(here, 'reference', 'solutions.py')}" ${task.id}`);
    if (a.code !== 0) {
      console.log(`${task.id}  could not apply the reference solution: ${a.out.split('\n').slice(-2).join(' ')}`);
      bad++;
      continue;
    }
    const c = await sh(checkCommand(task));
    const t = await sh(`python -m pytest ${testFiles} -q -x`);
    const changed = (await sh('git status --porcelain')).out.split(/\r?\n/).filter(Boolean).length;
    const ok = c.code === 0 && t.code === 0;
    console.log(`${task.id}  check ${c.code === 0 ? 'pass' : 'FAIL'}, regression tests ${t.code === 0 ? 'pass' : 'FAIL'}, files changed ${changed}${ok ? '' : '   <-- needs attention'}`);
    if (!ok) {
      bad++;
      console.log((c.code !== 0 ? c.out : t.out).split('\n').slice(-6).join('\n'));
    }
  }
  await resetRepo();
  console.log(bad === 0 ? '\nReference run OK: every check can pass with a correct change.' : `\n${bad} problem(s) found.`);
  process.exit(bad === 0 ? 0 : 1);
}
// ---------- talking to the extension in evaluation mode ----------
function readEvalInfo() {
  const file = path.join(os.tmpdir(), 'forge-coder-eval.json');
  if (!fs.existsSync(file)) {
    throw new Error(
      'The extension is not in evaluation mode. Turn on the setting forgeCoder.evalAutoAccept, then start the extension window again (it writes ' +
        file +
        ').',
    );
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function resetExtension(info) {
  const res = await fetch(info.url.replace(/\/mcp$/, '/eval/reset'), {
    method: 'POST',
    headers: { Authorization: `Bearer ${info.token}` },
  });
  if (!res.ok) {
    throw new Error(`The extension refused the reset (${res.status}). Is forgeCoder.evalAutoAccept on, and is this the running window?`);
  }
}

// ---------- one agent run (retries temporary errors and continues the same session) ----------
const CONTINUE_TEXT =
  'The previous attempt was interrupted by a temporary error. Continue the task from where you stopped. Do not repeat reads or edits you already made.';
const RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Problems that may go away by themselves. A daily quota ("retry in 21h") does not. */
function isTransient(msg) {
  if (/per day|PerDay|retry in \d+h/i.test(msg)) {
    return false;
  }
  return /\b(429|5\d\d)\b|rate limit|quota|too many|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|socket|network|overloaded|unavailable|high demand|unable to verify|certificate|cannot connect/i.test(
    msg,
  );
}

async function streamTurn(client, sessionId, text, stat, deadline) {
  const r = { error: '', status: 'unknown', timedOut: false };
  let timer;
  try {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      r.error = `timed out after ${timeoutS} s`;
      r.timedOut = true;
      return r;
    }
    timer = setTimeout(() => {
      r.error ||= `timed out after ${timeoutS} s`;
      r.timedOut = true;
      client.sessions.cancel(sessionId).catch(() => undefined);
    }, remaining);
    const stream = await client.sessions.createTurnStream(sessionId, {
      input: [{ type: 'user.message', content: text }],
    });
    for await (const event of stream) {
      if (event.type === 'model.message') {
        stat.modelRequests++;
      } else if (event.type === 'tool.response') {
        stat.toolCalls++;
      } else if (event.type === 'model.message.delta') {
        if (typeof event.content === 'string' && event.content.startsWith('[Model Error]')) {
          r.error ||= event.content;
        }
      } else if (event.type === 'turn.update') {
        if (event.state?.status === 'paused') {
          r.error ||= 'the turn paused and waits for input';
          await client.sessions.cancel(sessionId).catch(() => undefined);
        }
      } else if (event.type === 'turn.done') {
        const s = event.state ?? {};
        r.status = s.status ?? 'unknown';
        if (s.status === 'error') {
          r.error ||= s.message || 'the run failed';
        }
        if (s.status === 'done' && typeof s.output?.content === 'string' && s.output.content.startsWith('[Model Error]')) {
          r.error ||= s.output.content;
        }
        const m = s.metrics ?? {};
        stat.inputTokens += m.totalInputTokens ?? m.total_input_tokens ?? 0;
        stat.outputTokens += m.totalOutputTokens ?? m.total_output_tokens ?? 0;
        stat.totalTokens += m.totalTokens ?? m.total_tokens ?? 0;
        stat.costUsd += m.totalCostInUsd ?? m.total_cost_in_usd ?? 0;
      }
    }
  } catch (e) {
    r.error ||= e instanceof Error ? e.message : String(e);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
  return r;
}

async function runAgent(client, task) {
  const started = Date.now();
  const stat = { status: 'unknown', error: '', toolCalls: 0, modelRequests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, latencyS: 0, retries: 0 };
  const deadline = started + timeoutS * 1000;
  try {
    const { data: session } = await client.sessions.create({ agent: { name: agentName } });
    let text = task.instruction;
    for (let attempt = 0; ; attempt++) {
      const r = await streamTurn(client, session.id, text, stat, deadline);
      stat.status = r.status;
      stat.error = r.error;
      if (!r.error && r.status === 'done') {
        break;
      }
      if (r.timedOut || !r.error || !isTransient(r.error) || attempt >= RETRY_DELAYS_MS.length || Date.now() > deadline) {
        break;
      }
      stat.retries++;
      console.log(`  temporary error (${r.error.replace(/\s+/g, ' ').slice(0, 90)}), retry ${stat.retries} in ${RETRY_DELAYS_MS[attempt] / 1000}s`);
      await sleep(RETRY_DELAYS_MS[attempt]);
      text = stat.toolCalls > 0 ? CONTINUE_TEXT : task.instruction;
    }
  } catch (e) {
    stat.error ||= e instanceof Error ? e.message : String(e);
  }
  stat.latencyS = (Date.now() - started) / 1000;
  return stat;
}
// ---------- reporting ----------
const esc = (v) => {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const median = (a) => {
  if (!a.length) {
    return 0;
  }
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(0)}%` : 'n/a');

function writeReports(outDir, rows, startedAt) {
  const cols = ['id', 'title', 'outcome', 'check_passed', 'tests_passed', 'files_changed', 'tool_calls', 'model_requests', 'input_tokens', 'output_tokens', 'total_tokens', 'cost_usd', 'latency_s', 'retries', 'error'];
  const csv = [cols.join(',')]
    .concat(rows.map((r) => cols.map((c) => esc(r[c])).join(',')))
    .join('\n');
  fs.writeFileSync(path.join(outDir, 'results.csv'), csv + '\n');
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(rows, null, 2));

  const completed = rows.filter((r) => r.outcome === 'pass' || r.outcome === 'fail');
  const passed = rows.filter((r) => r.outcome === 'pass');
  const errors = rows.filter((r) => r.outcome === 'error');
  const lat = completed.map((r) => r.latency_s);
  const lines = [
    '# Evaluation summary',
    '',
    `- Date: ${startedAt.toISOString()}`,
    `- Agent: ${agentName}${args.note ? ` (${args.note})` : ''}`,
    `- Tasks attempted: ${rows.length}; completed by the agent (pass or fail): ${completed.length}; stopped by errors (model, quota, timeout): ${errors.length}`,
    `- **Success rate** (check script passes), of completed tasks: ${passed.length}/${completed.length} = ${pct(passed.length, completed.length)}`,
    `- Success rate of all attempted tasks: ${passed.length}/${rows.length} = ${pct(passed.length, rows.length)}`,
    `- **Test pass rate** (existing tests still pass after the change), of completed tasks: ${completed.filter((r) => r.tests_passed).length}/${completed.length} = ${pct(completed.filter((r) => r.tests_passed).length, completed.length)}`,
    `- **Latency** per completed task: mean ${mean(lat).toFixed(1)} s, median ${median(lat).toFixed(1)} s`,
    `- Tool calls per completed task: mean ${mean(completed.map((r) => r.tool_calls)).toFixed(1)}; model requests: mean ${mean(completed.map((r) => r.model_requests)).toFixed(1)}`,
    `- **Tokens** per completed task: mean ${Math.round(mean(completed.map((r) => r.total_tokens)))}; total over all attempts ${rows.reduce((s, r) => s + r.total_tokens, 0)}`,
    `- Retries after temporary errors (network, overload, rate limit): ${rows.reduce((s, r) => s + (r.retries || 0), 0)}`,
    `- Cost reported by TrueForge, total: $${rows.reduce((s, r) => s + Number(r.cost_usd || 0), 0).toFixed(4)}`,
    '',
    '| id | outcome | check | tests | files | tools | requests | tokens | latency (s) | error |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map(
      (r) =>
        `| ${r.id} | ${r.outcome} | ${r.check_passed ? 'pass' : 'fail'} | ${r.tests_passed ? 'pass' : 'fail'} | ${r.files_changed} | ${r.tool_calls} | ${r.model_requests} | ${r.total_tokens} | ${r.latency_s} | ${String(r.error || '').replace(/\|/g, '/').slice(0, 80)} |`,
    ),
    '',
  ];
  fs.writeFileSync(path.join(outDir, 'summary.md'), lines.join('\n'));
}

// ---------- main ----------
let tasks = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
if (typeof args.only === 'string') {
  const ids = args.only.split(',').map((s) => s.trim());
  tasks = tasks.filter((t) => ids.includes(t.id));
}
if (args.limit) {
  tasks = tasks.slice(0, Number(args.limit));
}
if (tasks.length === 0) {
  console.error('No tasks selected.');
  process.exit(2);
}

if (args.baseline) {
  await baseline(tasks);
}
if (args.reference) {
  await reference(tasks);
}

const client = new TrueForge({ baseUrl, timeoutInSeconds: timeoutS + 60 });
const info = readEvalInfo();
const startedAt = new Date();
const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
const outDir = path.join(here, 'results', stamp);
fs.mkdirSync(outDir, { recursive: true });
const rows = [];

for (const task of tasks) {
  console.log(`\n[${task.id}] ${task.title}`);
  await resetRepo();
  await resetExtension(info);
  const stat = await runAgent(client, task);
  const changed = (await sh('git status --porcelain')).out.split(/\r?\n/).filter(Boolean).length;
  const check = await sh(checkCommand(task));
  const tests = await sh(`python -m pytest ${testFiles} -q -x`);
  let outcome;
  if (check.code === 0) {
    outcome = 'pass';
  } else if (stat.error || stat.status !== 'done') {
    outcome = 'error';
  } else {
    outcome = 'fail';
  }
  const row = {
    id: task.id,
    title: task.title,
    outcome,
    check_passed: check.code === 0,
    tests_passed: tests.code === 0,
    files_changed: changed,
    tool_calls: stat.toolCalls,
    model_requests: stat.modelRequests,
    input_tokens: stat.inputTokens,
    output_tokens: stat.outputTokens,
    total_tokens: stat.totalTokens,
    cost_usd: stat.costUsd,
    latency_s: Number(stat.latencyS.toFixed(1)),
    retries: stat.retries,
    error: stat.error || (check.code === 0 ? '' : check.out.split('\n').slice(-1)[0]),
  };
  rows.push(row);
  writeReports(outDir, rows, startedAt);
  console.log(
    `  ${outcome.toUpperCase()}  check=${row.check_passed ? 'pass' : 'fail'} tests=${row.tests_passed ? 'pass' : 'fail'} files=${changed} tools=${stat.toolCalls} requests=${stat.modelRequests} tokens=${stat.totalTokens} time=${row.latency_s}s`,
  );
  if (row.error) {
    console.log(`  note: ${String(row.error).slice(0, 200)}`);
  }
  if (outcome === 'error' && /429|quota|rate limit|exceeded/i.test(stat.error)) {
    console.log('\nStopping: the model provider refused further requests (quota). Run the remaining tasks later with --only.');
    break;
  }
}

await resetRepo();
console.log(`\nResults written to ${outDir}`);
console.log(fs.readFileSync(path.join(outDir, 'summary.md'), 'utf8'));