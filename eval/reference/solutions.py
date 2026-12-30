"""Reference (known-correct) solutions for the evaluation tasks. Run from inside the test repository:

    python solutions.py t01
"""
import re
import sys
from pathlib import Path


def read(path):
    raw = Path(path).read_bytes().decode("utf-8")
    nl = "\r\n" if "\r\n" in raw else "\n"
    return raw.replace("\r\n", "\n"), nl


def write(path, text, nl):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_bytes(text.replace("\n", nl).encode("utf-8"))


def replace_once(path, old, new):
    text, nl = read(path)
    if text.count(old) != 1:
        raise SystemExit(f"anchor not found exactly once in {path}: {old[:60]!r} (found {text.count(old)})")
    write(path, text.replace(old, new), nl)


def append(path, addition):
    text, nl = read(path)
    write(path, text.rstrip("\n") + "\n" + addition, nl)


def t01():
    replace_once(
        "src/flask/helpers.py",
        'indicated by the\n    :envvar:`FLASK_DEBUG` environment variable. The default is ``False``.\n    """',
        'indicated by the\n    :envvar:`FLASK_DEBUG` environment variable. The default is ``False``.\n'
        "    The values ``0``, ``false``, ``no``, ``off`` and ``n`` are treated as false,\n"
        "    case-insensitively; any other non-empty value is treated as true.\n"
        '    """',
    )
    replace_once("src/flask/helpers.py", 'val.lower() not in {"0", "false", "no"}', 'val.lower() not in {"0", "false", "no", "off", "n"}')


def t02():
    append(
        "src/flask/helpers.py",
        '''

def is_truthy(value: str | None) -> bool:
    """Return ``True`` for '1', 'true', 'yes' and 'on' (any case), otherwise ``False``."""
    return value is not None and value.strip().lower() in {"1", "true", "yes", "on"}
''',
    )


def t03():
    append(
        "src/flask/helpers.py",
        '''

def slugify(text: str) -> str:
    """Lowercase ``text`` and join its ASCII letters and digits with single hyphens."""
    import re

    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
''',
    )


def t04():
    write(
        "src/flask/text_utils.py",
        '''"""Small text helpers."""

from __future__ import annotations


def word_count(text: str) -> int:
    """Return the number of whitespace-separated words in ``text``."""
    return len(text.split())
''',
        "\n",
    )


def t05():
    text, _ = read("src/flask/config.py")
    last = [line for line in text.split("\n") if line.strip()][-1]
    if "dict.__repr__" not in last:
        raise SystemExit(f"unexpected end of config.py: {last!r}")
    append(
        "src/flask/config.py",
        '''
    def get_bool(self, key: str, default: bool = False) -> bool:
        """Return ``key`` as a bool: the strings '1', 'true', 'yes' and 'on' are true."""
        if key not in self:
            return default
        value = self[key]
        if isinstance(value, str):
            return value.strip().lower() in {"1", "true", "yes", "on"}
        return bool(value)
''',
    )


def t06():
    anchor = "    for row in rows:\n        click.echo(template.format(*row))\n"
    command = '''

@click.command("config", short_help="Show the app's configuration as JSON.")
@with_appcontext
def config_command() -> None:
    """Print the loaded application's configuration as JSON.

    Values of keys containing SECRET, PASSWORD, TOKEN or KEY are shown as "***".
    """
    import json

    masked = ("SECRET", "PASSWORD", "TOKEN", "KEY")
    data = {
        str(key): "***" if any(word in str(key).upper() for word in masked) else value
        for key, value in current_app.config.items()
    }
    click.echo(json.dumps(data, indent=2, sort_keys=True, default=str))
'''
    replace_once("src/flask/cli.py", anchor, anchor + command)

    text, nl = read("src/flask/cli.py")
    m = re.search(r"^([ \t]+)self\.add_command\(routes_command\)", text, re.M)
    if not m:
        raise SystemExit("registration anchor not found")
    line = m.group(0)
    write("src/flask/cli.py", text.replace(line, line + "\n" + m.group(1) + "self.add_command(config_command)", 1), nl)

    append(
        "tests/test_cli.py",
        '''

def test_config_command(runner):
    import json

    app = Flask(__name__)
    app.config["SECRET_KEY"] = "s3cret"
    app.config["DB_PASSWORD"] = "pw"
    app.config["API_TOKEN"] = "tok"
    app.config["API_KEY"] = "key"
    app.config["MY_NAME"] = "demo"
    cli = FlaskGroup(create_app=lambda: app)
    result = runner.invoke(cli, ["config"])
    assert result.exit_code == 0
    data = json.loads(result.output)
    for name in ("SECRET_KEY", "DB_PASSWORD", "API_TOKEN", "API_KEY"):
        assert data[name] == "***"
    assert data["MY_NAME"] == "demo"
''',
    )

    text, nl = read("docs/cli.rst")
    m = re.search(r"^\.\. _dotenv:", text, re.M)
    if not m:
        raise SystemExit("docs anchor not found")
    section = '''Show the Config
---------------

The ``flask config`` command prints the loaded application's configuration as
JSON. The values of any key containing ``SECRET``, ``PASSWORD``, ``TOKEN`` or
``KEY`` are shown as ``"***"``.

.. code-block:: text

    $ flask --app hello config
    {
      "DEBUG": false,
      "SECRET_KEY": "***"
    }


'''
    write("docs/cli.rst", text[: m.start()] + section + text[m.start():], nl)


def t07():
    count = 0
    for folder in ("src", "tests"):
        for path in sorted(Path(folder).rglob("*.py")):
            text, nl = read(path)
            new = re.sub(r"\b_split_blueprint_path\b", "split_blueprint_path", text)
            if new != text:
                write(path, new, nl)
                count += 1
    if count == 0:
        raise SystemExit("_split_blueprint_path was not found")


def t08():
    append(
        "src/flask/helpers.py",
        '''

def clamp(value: float, low: float, high: float) -> float:
    """Limit ``value`` to the range from ``low`` to ``high``."""
    if low > high:
        raise ValueError("low must not be greater than high")
    return max(low, min(value, high))
''',
    )


TASKS = {"t01": t01, "t02": t02, "t03": t03, "t04": t04, "t05": t05, "t06": t06, "t07": t07, "t08": t08}

if __name__ == "__main__":
    task = sys.argv[1] if len(sys.argv) > 1 else ""
    if task not in TASKS:
        raise SystemExit("usage: python solutions.py " + "|".join(TASKS))
    TASKS[task]()
    print(f"reference solution for {task} applied")