// Minimal stand-in for the "vscode" module, so the pure logic of the extension can be unit-tested with plain Node.
export const workspace: { workspaceFolders: { uri: { fsPath: string } }[] | undefined } = { workspaceFolders: undefined };
export const window = {};
export const commands = {};
export const EndOfLine = { LF: 1, CRLF: 2 };
export const Uri = {};
export const FileType = {};
export class Range {}
export class Position {}
export class WorkspaceEdit {}
