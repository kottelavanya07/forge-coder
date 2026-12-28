import pathlib
import subprocess
import sys

from flask.helpers import split_blueprint_path

assert set(split_blueprint_path("a.b.c")) == {"a", "a.b", "a.b.c"}
for folder in ("src", "tests"):
    for path in pathlib.Path(folder).rglob("*.py"):
        assert "_split_blueprint_path" not in path.read_text(encoding="utf-8"), f"old name still used in {path}"
code = subprocess.run([sys.executable, "-m", "pytest", "tests/test_blueprints.py", "-q", "-x"]).returncode
assert code == 0, "blueprint tests fail"
print("OK")
