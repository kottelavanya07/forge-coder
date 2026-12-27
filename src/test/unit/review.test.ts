import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { applyEditSpecs, applyHunks, checkPythonSyntax, computeHunks } from '../../review';

function keep(original: string, proposed: string, accepted: number[]): string {
  return applyHunks(original, computeHunks(original, proposed), new Set(accepted));
}

describe('propose_edit: malformed or unsafe edits are rejected with a message the agent can act on', () => {
  it('applies a unique match', () => {
    assert.equal(applyEditSpecs('a\nb\nc\n', [{ old_text: 'b', new_text: 'B' }]), 'a\nB\nc\n');
  });
  it('applies several edits in order', () => {
    const edits = [
      { old_text: 'one', new_text: '1' },
      { old_text: 'two', new_text: '2' },
    ];
    assert.equal(applyEditSpecs('one two', edits), '1 2');
  });
  it('rejects text that is not in the file', () => {
    assert.throws(() => applyEditSpecs('abc', [{ old_text: 'zzz', new_text: 'y' }]), /not found/);
  });
  it('rejects text that matches more than once', () => {
    assert.throws(() => applyEditSpecs('a a', [{ old_text: 'a', new_text: 'b' }]), /more than once/);
  });
  it('rejects an empty old_text', () => {
    assert.throws(() => applyEditSpecs('abc', [{ old_text: '', new_text: 'x' }]), /empty/);
  });
  it('accepts Windows line endings in old_text', () => {
    assert.equal(applyEditSpecs('a\nb\n', [{ old_text: 'a\r\nb', new_text: 'x' }]), 'x\n');
  });
});

describe('per-hunk review: only accepted hunks are written', () => {
  const original = 'a\nb\nc\nd\n';
  const proposed = 'a\nB\nc\nD\n';

  it('finds one hunk per separate change', () => {
    assert.equal(computeHunks(original, proposed).length, 2);
  });
  it('accepting every hunk gives the proposed text', () => {
    assert.equal(keep(original, proposed, [0, 1]), proposed);
  });
  it('accepting no hunk leaves the file unchanged', () => {
    assert.equal(keep(original, proposed, []), original);
  });
  it('accepting only the first hunk', () => {
    assert.equal(keep(original, proposed, [0]), 'a\nB\nc\nd\n');
  });
  it('accepting only the second hunk', () => {
    assert.equal(keep(original, proposed, [1]), 'a\nb\nc\nD\n');
  });
  it('handles an insertion in the middle', () => {
    assert.equal(keep('a\nb\n', 'a\nX\nb\n', [0]), 'a\nX\nb\n');
    assert.equal(keep('a\nb\n', 'a\nX\nb\n', []), 'a\nb\n');
  });
  it('handles an insertion at the start and at the end', () => {
    assert.equal(keep('b\n', 'X\nb\n', [0]), 'X\nb\n');
    assert.equal(keep('a\n', 'a\nz\n', [0]), 'a\nz\n');
    assert.equal(keep('a\n', 'a\nz\n', []), 'a\n');
  });
  it('handles a deletion', () => {
    assert.equal(keep('a\nb\nc\n', 'a\nc\n', [0]), 'a\nc\n');
    assert.equal(keep('a\nb\nc\n', 'a\nc\n', []), 'a\nb\nc\n');
  });
  it('replaces one line with several lines', () => {
    assert.equal(keep('a\nb\nc\n', 'a\nB1\nB2\nc\n', [0]), 'a\nB1\nB2\nc\n');
  });
  it('reports no hunks when nothing changed', () => {
    assert.equal(computeHunks(original, original).length, 0);
  });
});

const hasPython = spawnSync('python', ['--version']).status === 0;

describe('syntax check: edits that would break a Python file are rejected before review', { skip: !hasPython && 'python is not on PATH' }, () => {
  it('accepts valid code', async () => {
    assert.equal(await checkPythonSyntax('x = 1\nprint(x)\n'), undefined);
  });
  it('reports a syntax error', async () => {
    const result = await checkPythonSyntax('def f(:\n    pass\n');
    assert.match(String(result), /SyntaxError/);
  });
  it('reads non-ASCII text as UTF-8', async () => {
    assert.equal(await checkPythonSyntax('# Copyright \u00a9 2015 CERN\nx = 1\n'), undefined);
  });
});
