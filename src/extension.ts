import * as vscode from 'vscode';
import * as path from 'path';
import { startMcpServer, McpHandle } from './mcpServer';
import { registerReview } from './review';
import { evalAutoAccept } from './safety';
import { AgentPanel } from './panel';

let mcp: McpHandle | undefined;

export async function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel('Forge Coder');
  context.subscriptions.push(output);
  output.appendLine('Forge Coder build: v10 (evaluation mode, port 7777)');
  registerReview(context);
  if (evalAutoAccept()) {
    output.appendLine('EVAL MODE: edits are applied automatically and commands run without asking. Turn forgeCoder.evalAutoAccept off when you are done.');
    void vscode.window.showWarningMessage('Forge Coder: EVAL MODE is on. Edits are applied WITHOUT review and commands run WITHOUT asking.');
  }

  const agentPanel = new AgentPanel(output);
  let editorPanel: vscode.WebviewPanel | undefined;
  const openAgentPanel = (): void => {
    if (editorPanel) {
      editorPanel.reveal(vscode.ViewColumn.Beside, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'forgeCoder.agentPanel',
      'Forge Agent',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true },
    );
    editorPanel = panel;
    panel.onDidDispose(() => {
      editorPanel = undefined;
    });
    agentPanel.resolveWebviewView(panel);
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(AgentPanel.viewType, agentPanel, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('forge-coder.openAgent', openAgentPanel),
    vscode.commands.registerCommand('forge-coder.inlineEdit', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        void vscode.window.showWarningMessage('Forge: select some code first, then run "Forge: Edit Selection" (Ctrl+Alt+K).');
        return;
      }
      const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
      if (!folder) {
        void vscode.window.showWarningMessage('Forge: the file must be inside the open workspace folder.');
        return;
      }
      const instruction = await vscode.window.showInputBox({
        title: 'Forge: Edit Selection',
        prompt: 'Describe the change in plain language',
        ignoreFocusOut: true,
      });
      if (!instruction || !instruction.trim()) {
        return;
      }
      const rel = path.relative(folder.uri.fsPath, editor.document.uri.fsPath).split(path.sep).join('/');
      const sel = editor.selection;
      const startLine = sel.start.line + 1;
      const endLine = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1;
      const message = [
        'Inline edit request.',
        `File: ${rel}`,
        `Selected lines: ${startLine}-${endLine}`,
        'Selected code (exact text):',
        '```',
        editor.document.getText(sel),
        '```',
        `Instruction: ${instruction.trim()}`,
        '',
        'Rules: change only the selected region. You already have its exact text, so do not search the repository. ' +
          'Make exactly ONE propose_edit call for this file; old_text must be copied exactly from the selected code and must match once; ' +
          'new_text must keep every line you are not changing. Do not edit any other file. After the call, report the tool result in one sentence.',
      ].join('\n');
      openAgentPanel();
      agentPanel.newChat();
      void agentPanel.submit(message);
    }),
  );

  try {
    mcp = await startMcpServer(context, output);
    output.appendLine(`MCP server listening at ${mcp.url}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    output.appendLine(`Could not start MCP server: ${msg}`);
    vscode.window.showErrorMessage(`Forge Coder: could not start the MCP server. ${msg}`);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('forge-coder.showMcpInfo', async () => {
      if (!mcp) {
        vscode.window.showErrorMessage('Forge Coder: the MCP server is not running. See the "Forge Coder" output.');
        output.show();
        return;
      }
      output.appendLine(`URL:    ${mcp.url}`);
      output.appendLine(`Header: Authorization: Bearer ${mcp.token}`);
      output.show();
      const choice = await vscode.window.showInformationMessage(`Forge Coder MCP server: ${mcp.url}`, 'Copy URL', 'Copy Token');
      if (choice === 'Copy URL') {
        await vscode.env.clipboard.writeText(mcp.url);
      } else if (choice === 'Copy Token') {
        await vscode.env.clipboard.writeText(mcp.token);
      }
    }),
  );
}

export function deactivate() {
  mcp?.dispose();
}
