import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { parseMentions } from '../../mentions';

describe('@mentions parsing', () => {
  it('finds files and symbols', () => {
    assert.deepEqual(parseMentions('Explain @get_debug_flag and @src/flask/helpers.py'), [
      { kind: 'auto', value: 'get_debug_flag' },
      { kind: 'auto', value: 'src/flask/helpers.py' },
    ]);
  });
  it('understands explicit kinds', () => {
    assert.deepEqual(parseMentions('see @file:src/a.py and @symbol:Foo'), [
      { kind: 'file', value: 'src/a.py' },
      { kind: 'symbol', value: 'Foo' },
    ]);
  });
  it('ignores e-mail addresses', () => {
    assert.deepEqual(parseMentions('mail me@example.com now'), []);
  });
  it('strips a trailing full stop', () => {
    assert.deepEqual(parseMentions('look at @helpers.py.'), [{ kind: 'auto', value: 'helpers.py' }]);
  });
  it('removes duplicates', () => {
    assert.equal(parseMentions('@a.py and @a.py').length, 1);
  });
  it('keeps at most 6 mentions', () => {
    const text = Array.from({ length: 10 }, (_, i) => `@f${i}.py`).join(' ');
    assert.equal(parseMentions(text).length, 6);
  });
  it('accepts Windows paths', () => {
    assert.deepEqual(parseMentions('@src\\flask\\cli.py'), [{ kind: 'auto', value: 'src/flask/cli.py' }]);
  });
});
