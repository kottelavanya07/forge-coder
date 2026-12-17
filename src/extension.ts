import * as vscode from 'vscode';
import { startMcpServer, McpHandle } from './mcpServer';
import { AgentChat, AgentPanel } from './panel';
import { registerReview } from './review';

let mcp: McpHandle | undefined;
let deactivated = false;

export function activate(context: vscode.ExtensionContext): void {
  deactivated = false;
  const output = vscode.window.createOutputChannel('Forge Coder');
  context.subscriptions.push(output);
  output.appendLine('Forge Coder build: v6 (agent panel + stop, port 7777)');
  registerReview(context);
  const agentPanel = new AgentPanel(output);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      AgentPanel.viewType,
      new AgentPanel(output),
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.commands.registerCommand('forge-coder.openAgent', () => AgentChat.openEditorPanel(output)),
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

  void startMcpServer(context, output).then((handle) => {
    if (deactivated) {
      handle.dispose();
      return;
    }
    mcp = handle;
    output.appendLine(`MCP server listening at ${mcp.url}`);
  }).catch((e: unknown) => {
    if (deactivated) {
      return;
    }
    const msg = e instanceof Error ? e.message : String(e);
    output.appendLine(`Could not start MCP server: ${msg}`);
    vscode.window.showErrorMessage(`Forge Coder: could not start the MCP server. ${msg}`);
  });
}

export function deactivate() {
  deactivated = true;
  mcp?.dispose();
  mcp = undefined;
}