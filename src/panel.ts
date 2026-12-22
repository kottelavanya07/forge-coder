import * as vscode from 'vscode';
import * as crypto from 'crypto';
import type { TrueForge, TrueForgeApi } from '@truefoundry/trueforge-sdk';
import { cancelAllEdits } from './cancel';

interface ToolCallLite {
  id: string;
  function: { name: string; arguments: string };
}

// Only the event fields this panel reads.
interface Ev {
  type: string;
  id: string;
  threadId?: string | null;
  content?: string | null;
  finishReason?: string | null;
  toolCalls?: ToolCallLite[];
  toolCallId?: string;
  title?: string;
  state?: { status: string; reason?: string; message?: string; output?: { content?: string | null } | null };
}

interface RunState {
  streamed: boolean;
  error?: string;
}

interface RunResult {
  error?: string;
  produced: boolean;
}

// The SDK is loaded only when the first message is sent, so a problem in it can never stop the extension from starting.
let sdk: typeof import('@truefoundry/trueforge-sdk') | undefined;

async function loadSdk(): Promise<typeof import('@truefoundry/trueforge-sdk')> {
  if (!sdk) {
    sdk = await import('@truefoundry/trueforge-sdk');
  }
  return sdk;
}

function shorten(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n) + '...' : one;
}

function brief(msg: string): string {
  return shorten(msg.replace(/^\[Model Error\]\s*/i, ''), 140);
}

/** Problems that may go away by themselves: worth a retry. An invalid key (401/403) is not one of them. */
function isTransient(msg: string): boolean {
  return /\b(429|5\d\d)\b|rate limit|quota|too many|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|socket|network|overloaded|unavailable|high demand|unable to verify|certificate|cannot connect/i.test(
    msg,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AgentPanel implements vscode.WebviewViewProvider {
  static readonly viewType = 'forgeCoder.agentView';

  private view?: { webview: vscode.Webview };
  private client?: TrueForge;
  private clientUrl = '';
  private sessionId?: string;
  private sessionAgent?: string;
  private busy = false;
  private stopped = false;
  private textBuffer = '';
  private resumeText?: string;

  constructor(private readonly output: vscode.OutputChannel) {}

  resolveWebviewView(view: { webview: vscode.Webview }): void {
    this.output.appendLine('[panel] resolveWebviewView called');
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.html();
    view.webview.onDidReceiveMessage((m: { type: string; text?: string }) => {
      if (m.type === 'send' && m.text) {
        void this.send(m.text);
      } else if (m.type === 'stop') {
        void this.stop();
      } else if (m.type === 'new') {
        this.newChat();
      }
    });
  }

  /** Starts a fresh conversation, so the next request begins on the main agent again. */
  newChat(): void {
    cancelAllEdits();
    this.sessionId = undefined;
    this.sessionAgent = undefined;
    this.resumeText = undefined;
  }

  /** Lets editor commands (such as inline edit) send a message as if it was typed in the panel. */
  submit(text: string): Promise<void> {
    return this.send(text);
  }

  /** Mirrors everything the panel shows into the "Forge Coder" output, so a run can be copied and kept. */
  private log(m: Record<string, unknown>): void {
    const type = String(m.type);
    const flush = () => {
      if (this.textBuffer) {
        this.output.appendLine(`[panel] agent said: ${this.textBuffer.replace(/\s+/g, ' ').slice(0, 800)}`);
        this.textBuffer = '';
      }
    };
    if (type === 'busy') {
      if (m.value === false) {
        flush();
      }
      return;
    }
    if (type === 'delta') {
      this.textBuffer += String(m.text ?? '');
      return;
    }
    flush();
    const body = m.text ?? m.message ?? m.content ?? (m.name ? `${String(m.name)} ${String(m.args ?? '')}` : '');
    this.output.appendLine(`[panel] ${type}: ${String(body).slice(0, 400)}`);
  }

  private post(message: Record<string, unknown>): void {
    this.log(message);
    void this.view?.webview.postMessage(message);
  }

  private async getClient(): Promise<TrueForge> {
    const url = vscode.workspace.getConfiguration('forgeCoder').get<string>('trueForgeUrl', 'http://localhost:8790');
    if (!this.client || url !== this.clientUrl) {
      const sdkModule = await loadSdk();
      this.client = new sdkModule.TrueForge({ baseUrl: url, timeoutInSeconds: 600 });
      this.clientUrl = url;
      this.sessionId = undefined;
      this.sessionAgent = undefined;
    }
    return this.client;
  }

  private async send(text: string): Promise<void> {
    if (this.busy) {
      this.post({ type: 'error', message: 'A run is already in progress. Press Stop first.' });
      return;
    }
    this.busy = true;
    this.stopped = false;
    this.post({ type: 'user', text });
    this.post({ type: 'busy', value: true });

    const cfg = vscode.workspace.getConfiguration('forgeCoder');
    const primary = cfg.get<string>('agentName', 'forge-coder-agent');
    const fallback = cfg.get<string>('fallbackAgentName', 'forge-coder-agent-fallback');
    // Keep talking to whichever agent this conversation is already on.
    const current = this.sessionAgent ?? primary;
    let triedFallback = false;

    try {
      const startedAt = Date.now();
      let result = await this.runTurn(text, current);

      // 1) Temporary problems: retry with a growing delay. If the agent had already made progress,
      //    the retry resumes the same conversation instead of starting over.
      const delays = [2000, 6000, 15000];
      let attempt = 0;
      while (
        result.error &&
        !this.stopped &&
        isTransient(result.error) &&
        attempt < delays.length &&
        (result.produced || Date.now() - startedAt < 20000)
      ) {
        const wait = delays[attempt];
        attempt++;
        this.post({
          type: 'status',
          text: `Model problem: ${brief(result.error)}. ${result.produced ? 'Resuming' : 'Retrying'} in ${wait / 1000}s (attempt ${attempt} of ${delays.length})...`,
        });
        await sleep(wait);
        if (this.stopped) {
          break;
        }
        result = await this.runTurn(text, current);
      }

      // 2) Still failing without any progress: switch to the second configured model automatically.
      if (result.error && !result.produced && !this.stopped && fallback && fallback !== current) {
        triedFallback = true;
        this.post({
          type: 'status',
          text: `The main model is not answering (${brief(result.error)}). Switching to the fallback model (agent "${fallback}") automatically...`,
        });
        result = await this.runTurn(text, fallback);
      }

      // 3) Nothing worked: one clear message, nothing left half-done.
      if (result.error && !this.stopped) {
        cancelAllEdits();
        this.output.appendLine(`[panel] giving up: ${result.error}`);
        this.post({
          type: 'error',
          message:
            `Could not get an answer from the model: ${brief(result.error)}. ` +
            (triedFallback ? 'The fallback model failed too. ' : '') +
            'Nothing was changed in your workspace. Check the model and its API key in TrueForge (Settings > Models), or wait a few minutes if the provider is busy, then try again' +
            (result.produced ? ' (type "continue" to resume this conversation).' : '.'),
        });
      }
    } finally {
      this.busy = false;
      this.post({ type: 'busy', value: false });
    }
  }

  /** One attempt: stream a turn on the given agent. Never throws; reports the error instead. */
  private async runTurn(text: string, agentName: string): Promise<RunResult> {
    const events = new Map<string, TrueForgeApi.TurnStreamingEvent>();
    const announced = new Set<string>();
    const run: RunState = { streamed: false };
    this.post({ type: 'status', text: `Using agent "${agentName}"` });
    try {
      const client = await this.getClient();
      let content = text;
      if (!this.sessionId || this.sessionAgent !== agentName) {
        const { data: session } = await client.sessions.create({ agent: { name: agentName } });
        this.sessionId = session.id;
        this.sessionAgent = agentName;
        this.output.appendLine(`[panel] session ${session.id} on agent ${agentName}`);
      } else if (this.resumeText) {
        content = this.resumeText;
      }
      this.resumeText = undefined;
      const stream = await client.sessions.createTurnStream(this.sessionId, {
        input: [{ type: 'user.message', content }],
      });
      for await (const event of stream) {
        this.handle(event, events, announced, run);
      }
    } catch (e) {
      let msg = e instanceof Error ? e.message : String(e);
      if (/fetch failed|ECONNREFUSED/i.test(msg)) {
        msg = `Could not reach TrueForge at ${this.clientUrl}. Is it running? (${msg})`;
      }
      run.error = run.error ?? msg;
    }
    const produced = run.streamed || announced.size > 0;
    if (run.error) {
      this.output.appendLine(`[panel] error on agent ${agentName}: ${run.error}`);
      if (produced) {
        this.resumeText =
          'Your previous attempt was interrupted by a temporary model error. Continue the task from where you stopped. ' +
          'Do not repeat searches or reads you already did, and do not resend edits that were already sent.';
      }
    }
    return { error: run.error, produced };
  }

  private handle(
    event: TrueForgeApi.TurnStreamingEvent,
    events: Map<string, TrueForgeApi.TurnStreamingEvent>,
    announced: Set<string>,
    run: RunState,
  ): void {
    if (!sdk) {
      return;
    }
    if (sdk.isEventDelta(event)) {
      const base = events.get(event.id);
      if (base) {
        sdk.mergeEventDelta(base, event);
      }
    } else {
      events.set(event.id, event);
    }
    const e = event as unknown as Ev;

    switch (e.type) {
      case 'model.message.delta':
        if (e.content && e.content.startsWith('[Model Error]')) {
          run.error = run.error ?? e.content;
          break;
        }
        if (e.threadId === 'main' && e.content) {
          run.streamed = true;
          this.post({ type: 'delta', text: e.content });
        }
        if (e.finishReason) {
          this.announceToolCalls(events.get(e.id), announced);
        }
        break;
      case 'thread.created':
        this.post({ type: 'status', text: `Subagent started: ${e.title ?? ''}` });
        break;
      case 'tool.response':
        this.post({ type: 'toolResult', content: shorten(e.content ?? '', 300) });
        break;
      case 'tool.approval_required':
        this.post({ type: 'status', text: 'A tool is waiting for approval in the TrueForge UI.' });
        break;
      case 'turn.update':
        if (e.state?.status === 'paused') {
          this.post({ type: 'status', text: 'Run paused (waiting for input in TrueForge).' });
        }
        break;
      case 'turn.done':
        if (e.state?.status === 'done') {
          const out = e.state.output?.content;
          if (out && out.startsWith('[Model Error]')) {
            run.error = run.error ?? out;
          } else {
            if (!run.streamed && out) {
              this.post({ type: 'delta', text: out });
            }
            this.post({ type: 'status', text: 'Done.' });
          }
        } else if (e.state?.status === 'cancelled') {
          this.post({ type: 'status', text: `Stopped (${e.state.reason ?? 'cancelled'}). No unreviewed edits were written.` });
        } else if (e.state?.status === 'error') {
          run.error = run.error ?? e.state.message ?? 'The run failed.';
        }
        break;
      default:
        break;
    }
  }

  private announceToolCalls(base: TrueForgeApi.TurnStreamingEvent | undefined, announced: Set<string>): void {
    const msg = base as unknown as Ev | undefined;
    for (const call of msg?.toolCalls ?? []) {
      if (announced.has(call.id)) {
        continue;
      }
      announced.add(call.id);
      let name = call.function.name;
      let args = call.function.arguments;
      if (name === 'call_tool') {
        try {
          const parsed = JSON.parse(args || '{}') as { tool_name?: string; input?: unknown; arguments?: unknown };
          name = parsed.tool_name ?? name;
          args = JSON.stringify(parsed.input ?? parsed.arguments ?? {});
        } catch {
          // keep the wrapper name
        }
      }
      this.post({ type: 'tool', name, args: shorten(args, 160) });
    }
  }

  private async stop(): Promise<void> {
    this.stopped = true;
    cancelAllEdits(); // close any open diff review first so nothing is written
    if (!this.sessionId) {
      return;
    }
    try {
      await (await this.getClient()).sessions.cancel(this.sessionId);
      this.post({ type: 'status', text: 'Stop requested.' });
    } catch (e) {
      this.post({ type: 'error', message: `Could not cancel: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  private html(): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 8px; display: flex; flex-direction: column; height: 100vh; box-sizing: border-box; margin: 0; }
  #log { flex: 1; overflow-y: auto; margin-bottom: 8px; }
  .msg { white-space: pre-wrap; margin: 6px 0; padding: 6px 8px; border-radius: 4px; word-break: break-word; }
  .user { background: var(--vscode-editor-inactiveSelectionBackground); }
  .agent { background: transparent; }
  .tool { font-family: var(--vscode-editor-font-family); font-size: 0.9em; color: var(--vscode-textLink-foreground); }
  .toolres { font-family: var(--vscode-editor-font-family); font-size: 0.85em; opacity: 0.7; margin-left: 12px; }
  .status { font-style: italic; opacity: 0.7; font-size: 0.9em; }
  .error { color: var(--vscode-errorForeground); }
  textarea { width: 100%; box-sizing: border-box; min-height: 64px; resize: vertical; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); padding: 6px; font-family: inherit; }
  .row { display: flex; gap: 6px; margin-top: 6px; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 12px; cursor: pointer; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button:disabled { opacity: 0.5; cursor: default; }
</style>
</head>
<body>
  <div id="log"></div>
  <textarea id="input" placeholder="Ask the agent to change your code. Enter to send, Shift+Enter for a new line."></textarea>
  <div class="row">
    <button id="send">Send</button>
    <button id="stop" class="secondary" disabled>Stop</button>
    <button id="new" class="secondary">New chat</button>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const log = document.getElementById('log');
  const input = document.getElementById('input');
  const sendBtn = document.getElementById('send');
  const stopBtn = document.getElementById('stop');
  let current = null;

  function add(cls, text) {
    const d = document.createElement('div');
    d.className = 'msg ' + cls;
    d.textContent = text;
    log.appendChild(d);
    log.scrollTop = log.scrollHeight;
    return d;
  }
  function send() {
    const t = input.value.trim();
    if (!t) { return; }
    input.value = '';
    vscode.postMessage({ type: 'send', text: t });
  }
  sendBtn.onclick = send;
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });
  stopBtn.onclick = function () { vscode.postMessage({ type: 'stop' }); };
  document.getElementById('new').onclick = function () {
    log.innerHTML = '';
    current = null;
    vscode.postMessage({ type: 'new' });
  };
  window.addEventListener('message', function (ev) {
    const m = ev.data;
    if (m.type === 'user') { current = null; add('user', m.text); }
    else if (m.type === 'delta') {
      if (!current) { current = add('agent', ''); }
      current.textContent += m.text;
      log.scrollTop = log.scrollHeight;
    }
    else if (m.type === 'tool') { current = null; add('tool', 'tool: ' + m.name + ' ' + m.args); }
    else if (m.type === 'toolResult') { add('toolres', m.content); }
    else if (m.type === 'status') { current = null; add('status', m.text); }
    else if (m.type === 'error') { current = null; add('error', m.message); }
    else if (m.type === 'busy') { sendBtn.disabled = m.value; stopBtn.disabled = !m.value; }
  });
</script>
</body>
</html>`;
  }
}