// Runs the unit tests with plain Node (no VS Code needed): bundles each test with esbuild, then uses node --test.
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const dir = path.join(root, 'src', 'test', 'unit');
const outdir = path.join(root, 'out-unit');
const entries = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.test.ts'))
  .map((f) => path.join(dir, f));

esbuild.buildSync({
  entryPoints: entries,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outdir,
  alias: { vscode: path.join(dir, 'vscode-stub.ts') },
  logLevel: 'warning',
});

const files = entries.map((e) => path.join(outdir, path.basename(e, '.ts') + '.js'));
const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(result.status === null ? 1 : result.status);
