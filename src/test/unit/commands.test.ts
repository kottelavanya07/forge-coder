import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { runCommandWithApproval } from '../../commands';

const blocked = [
  'git add .',
  'git commit -m "x"',
  'git push origin main',
  'git checkout -- .',
  'rm -rf build',
  'del file.txt',
  'echo hi > out.txt',
  'type a.txt >> b.txt',
  'curl https://example.com',
  'pip install requests',
  'npm install',
  'Remove-Item a.txt',
  'Set-Content a.txt hi',
  'sed -i s/a/b/ f.py',
  'sudo ls',
  'shutdown /s',
];

const allowed = ['pytest tests/test_cli.py -q', 'git status --short', 'git diff', 'python -m pytest -q 2>&1'];

describe('run_command safety rules', () => {
  for (const cmd of blocked) {
    it(`blocks: ${cmd}`, async () => {
      const result = await runCommandWithApproval(cmd);
      assert.match(result, /^Blocked by Forge Coder/);
    });
  }
  for (const cmd of allowed) {
    it(`lets through to the approval step: ${cmd}`, async () => {
      // In this test there is no open workspace, so a command that passes the deny-list stops at "No folder is open".
      await assert.rejects(runCommandWithApproval(cmd), /No folder is open/);
    });
  }
  it('rejects an empty command', async () => {
    await assert.rejects(runCommandWithApproval('   '), /Empty command/);
  });
  it('rejects a very long command', async () => {
    await assert.rejects(runCommandWithApproval('x'.repeat(501)), /too long/);
  });
});
