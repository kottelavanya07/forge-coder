import * as vscode from 'vscode';
import { startMcpServer, McpHandle } from './mcpServer';
import { registerReview } from './review';

let mcp: McpHandle | undefined;

export async function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel('Forge Coder');
  context.subscriptions.push(output);
  output.appendLine('Forge Coder build: v3 (propose_edit + diff review, port 7777)');
  registerReview(context);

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
      const choice = await vscode.window.showInformationMessage(
        `Forge Coder MCP server: ${mcp.url}`,
        'Copy URL',
        'Copy Token',
      );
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
