import json
import subprocess

from click.testing import CliRunner
from flask import Flask
from flask.cli import FlaskGroup

app = Flask(__name__)
app.config["SECRET_KEY"] = "s"
app.config["DB_PASSWORD"] = "p"
app.config["API_TOKEN"] = "t"
app.config["API_KEY"] = "k"
app.config["MY_NAME"] = "demo"

runner = CliRunner()
cli = FlaskGroup(create_app=lambda: app)
assert "config" in runner.invoke(cli, ["--help"]).output, "config is missing from --help"
result = runner.invoke(cli, ["config"])
assert result.exit_code == 0, result.output
data = json.loads(result.output)
for key in ("SECRET_KEY", "DB_PASSWORD", "API_TOKEN", "API_KEY"):
    assert data[key] == "***", key
assert data["MY_NAME"] == "demo"

status = subprocess.run(["git", "status", "--porcelain"], capture_output=True, text=True).stdout.splitlines()
changed = [line[3:].strip() for line in status]
assert len(changed) >= 3, f"expected 3 or more changed files, got {changed}"
assert any(c.startswith("tests/") for c in changed), "no test file changed"
assert any(c.startswith("docs/") for c in changed), "no docs file changed"
print("OK")
