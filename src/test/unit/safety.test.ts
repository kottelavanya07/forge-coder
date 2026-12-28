import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { beginRun, checkEdit, currentRunId, DEFAULT_PROTECTED_PATHS, globToRegExp, isProtected, isSecretFile } from '../../safety';

const limits = { maxFilesPerRun: 2, maxEditsPerCall: 3 };
const patterns = DEFAULT_PROTECTED_PATHS;

describe('glob matching', () => {
  it('matches lock files at any depth', () => {
    const re = globToRegExp('**/*.lock');
    assert.equal(re.test('poetry.lock'), true);
    assert.equal(re.test('a/b/c.lock'), true);
    assert.equal(re.test('a.lock.txt'), false);
  });
  it('matches everything under a folder', () => {
    const re = globToRegExp('.git/**');
    assert.equal(re.test('.git/config'), true);
    assert.equal(re.test('.git/hooks/pre-commit'), true);
    assert.equal(re.test('src/.git/x'), false);
  });
  it('single star stays inside one folder', () => {
    const re = globToRegExp('src/*.py');
    assert.equal(re.test('src/a.py'), true);
    assert.equal(re.test('src/x/a.py'), false);
  });
});

describe('protected paths', () => {
  for (const p of ['.git/config', '.env', '.env.production', 'package-lock.json', 'poetry.lock', 'LICENSE', 'agents/instructions.md', '.github/workflows/ci.yml', 'cert/server.pem']) {
    it(`protects ${p}`, () => assert.equal(isProtected(p, patterns), true));
  }
  for (const p of ['src/flask/cli.py', 'tests/test_cli.py', 'docs/cli.rst', 'README.md']) {
    it(`allows ${p}`, () => assert.equal(isProtected(p, patterns), false));
  }
  it('understands Windows separators', () => assert.equal(isProtected('.git\\config', patterns), true));
});

describe('secret files cannot be read', () => {
  for (const p of ['.env', 'config/.env.production', 'server.pem', 'keys/id_rsa', 'a/b/private.key']) {
    it(`blocks ${p}`, () => assert.equal(isSecretFile(p), true));
  }
  for (const p of ['.env.example', 'src/flask/cli.py', 'docs/config.rst']) {
    it(`allows ${p}`, () => assert.equal(isSecretFile(p), false));
  }
});

describe('permission modes and run limits', () => {
  it('read-only refuses every edit', () => {
    assert.match(String(checkEdit('src/a.py', 1, 'read-only', patterns, limits)), /switched off/);
  });
  it('edits-only allows edits', () => {
    beginRun();
    assert.equal(checkEdit('src/a.py', 1, 'edits-only', patterns, limits), undefined);
  });
  it('refuses protected paths in every mode that allows edits', () => {
    beginRun();
    assert.match(String(checkEdit('.git/config', 1, 'edits-and-commands', patterns, limits)), /protected/);
  });
  it('refuses too many edits in one call', () => {
    beginRun();
    assert.match(String(checkEdit('src/a.py', 4, 'edits-and-commands', patterns, limits)), /Too many edits/);
  });
  it('stops after the per-run file limit, but allows the same file again', () => {
    beginRun();
    assert.equal(checkEdit('a.py', 1, 'edits-and-commands', patterns, limits), undefined);
    assert.equal(checkEdit('b.py', 1, 'edits-and-commands', patterns, limits), undefined);
    assert.match(String(checkEdit('c.py', 1, 'edits-and-commands', patterns, limits)), /Per-run limit/);
    assert.equal(checkEdit('a.py', 1, 'edits-and-commands', patterns, limits), undefined);
  });
  it('a new run resets the file count', () => {
    beginRun();
    checkEdit('a.py', 1, 'edits-and-commands', patterns, limits);
    checkEdit('b.py', 1, 'edits-and-commands', patterns, limits);
    beginRun();
    assert.equal(checkEdit('c.py', 1, 'edits-and-commands', patterns, limits), undefined);
  });
  it('every run gets a new id', () => {
    const before = currentRunId();
    beginRun();
    assert.equal(currentRunId(), before + 1);
  });
});
